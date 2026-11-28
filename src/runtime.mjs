// 事务执行运行时。
//
// 并发控制采用快照隔离 + 乐观并发（OCC）：
//   - 每个事务在 begin 时拿到一份只读快照；
//   - 条件读取分两类登记：按编号的点读（记录当时版本）与范围谓词读
//     （记录“范围内无占用”之类的谓词，提交时重新求值，防止幻读）；
//   - 写入先缓冲，提交时依次核对点读版本、谓词是否仍成立、写-写冲突、
//     分组余额/不可变下界等不变量，全部通过才落地并把凭条转为已承诺。
// 凭条账本独立于事务缓冲：已被模拟发放口收到的凭条按原编号保留，重试不重复兑现。

import { formatExpr } from './compiler.mjs';

let idCounter = 0;
const nextId = (prefix) => `${prefix}-${++idCounter}`;

export class TxAbort extends Error {
  constructor(message, reason = 'explicit') {
    super(message);
    this.name = 'TxAbort';
    this.reason = reason;
  }
}

export class ConflictError extends Error {
  constructor(message, conflicts) {
    super(message);
    this.name = 'ConflictError';
    this.conflicts = conflicts;
  }
}

export class VoucherError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VoucherError';
  }
}

// 范围查询在某个视图上求值的统一接口（事务视图与“假设提交”视图共用）。
class View {
  constructor(store, flagState, buffers) {
    this.store = store;
    this.flagState = flagState;
    this.buffers = buffers; // 表名 -> Map(id -> {row}) 的本地写缓冲
  }

  all(table) {
    const out = [];
    const buf = this.buffers.get(table);
    for (const row of this.store.committedRows(table)) {
      const override = buf?.get(row.id);
      if (override) out.push({ ...override.row });
      else out.push(row);
    }
    if (buf) {
      for (const [, entry] of buf) {
        if (entry.inserted) out.push({ ...entry.row });
      }
    }
    return out;
  }

  get(table, id) {
    const buf = this.buffers.get(table);
    const hit = buf?.get(id);
    if (hit) return { ...hit.row };
    const row = this.store.committedGet(table, id);
    return row ? { ...row } : null;
  }

  flag(name) {
    return this.flagState.get(name) ?? false;
  }
}

export class Store {
  constructor(schema, fixtures, flagState = new Map()) {
    this.schema = schema;
    // table -> Map(id -> { row, version })
    this.tables = new Map();
    for (const t of schema.tables) this.tables.set(t.name, new Map());
    for (const [table, rows] of Object.entries(fixtures)) {
      if (!this.tables.has(table)) throw new Error(`未知表 ${table}`);
      const map = this.tables.get(table);
      for (const [id, row] of Object.entries(rows)) {
        map.set(id, { row: { id, ...row }, version: 1 });
      }
    }
    this.flagState = new Map(flagState);
    this.commitLog = [];          // 已提交事务（按提交顺序）
    this.ledger = new VoucherLedger();
    this.logicalClock = 0;
  }

  committedRows(table) {
    return [...this.tables.get(table).values()].map((e) => ({ ...e.row }));
  }
  committedGet(table, id) {
    const entry = this.tables.get(table).get(id);
    return entry ? { ...entry.row } : null;
  }
  committedVersion(table, id) {
    return this.tables.get(table).get(id)?.version ?? null;
  }
  snapshot() {
    // 快照用版本号表示；所有读基于当前已提交表，提交时按版本核对。
    this.logicalClock += 1;
    return { tick: this.logicalClock };
  }

  begin(compiled, txName, args, label) {
    const entry = compiled.transactions.get(txName);
    if (!entry) throw new Error(`未编译的事务 ${txName}`);
    if (args.length !== entry.ast.params.length) {
      throw new Error(`事务 ${txName} 需要 ${entry.ast.params.length} 个参数，实际 ${args.length}`);
    }
    const tx = new Transaction(this, compiled, entry, args, label ?? txName);
    return tx;
  }
}

class Transaction {
  constructor(store, compiled, entry, args, label) {
    this.store = store;
    this.compiled = compiled;
    this.ast = entry.ast;
    this.analysis = entry.analysis;
    this.label = label;
    this.params = new Map(entry.ast.params.map((p, i) => [p, args[i]]));
    this.snapshot = store.snapshot();
    this.buffers = new Map();
    for (const t of store.schema.tables) this.buffers.set(t.name, new Map());
    this.pointReads = [];
    this.rangeReads = [];
    this._rangeKeys = new Set();
    this.flagReads = [];
    this.attempts = [];
    this.status = 'pending'; // pending | committed | aborted
    this.prepared = false;
    this.result = null;
    this.voucherPlans = []; // 本次尝试计划签出的凭条
    this.allVoucherLedgerIds = new Set(); // 整个事务（含历次重试）签出的全部账本条目
    this.lastConflict = null;
  }

  bufferFor(table) {
    return this.buffers.get(table);
  }

  // ---- 解释执行（一次尝试） ----
  async execute() {
    const attempt = {
      attempt: this.attempts.length + 1,
      startedTick: this.store.logicalClock,
      decisions: [],
      rangeReads: [],
      pointReads: [],
      vouchers: [],
    };
    this.currentAttempt = attempt;
    this.pointReads = [];
    this.rangeReads = [];
    this._rangeKeys = new Set();
    this.flagReads = [];
    this.voucherPlans = [];
    for (const map of this.buffers.values()) map.clear();
    const scope = new Scope(this.params, this);
    try {
      for (const st of this.ast.body) await execStmt(st, scope, this, attempt);
      attempt.finished = 'completed';
    } catch (error) {
      if (error instanceof TxAbort) {
        attempt.finished = 'aborted';
        attempt.abortMessage = error.message;
      } else {
        attempt.finished = 'error';
        attempt.error = error.message;
      }
      throw error;
    } finally {
      this.attempts.push(attempt);
    }
  }

  view() {
    return new View(this.store, this.store.flagState, this.buffers);
  }

  // 仅含已提交数据的视图（忽略本事务缓冲），用于谓词幻读检测。
  committedOnlyView() {
    return new View(this.store, this.store.flagState, emptyBuffers(this.buffers));
  }

  // ---- 读登记 ----
  notePointRead(table, id, field) {
    const version = this.store.committedVersion(table, id);
    const rec = { table, id: String(id), field: field ?? null, version, tick: this.store.logicalClock };
    const attempt = this.currentAttempt;
    if (!this.pointReads.some((r) => r.table === table && r.id === rec.id && r.field === rec.field)) {
      this.pointReads.push(rec);
    }
    attempt.pointReads.push(rec);
    return version;
  }

  noteFlagRead(name) {
    const rec = { flag: name, value: this.store.flagState.get(name) ?? false, tick: this.store.logicalClock };
    this.flagReads.push(rec);
    this.currentAttempt.decisions.push({
      kind: 'flag', line: null, ...rec,
      text: `读取站点开关 open(${name}) = ${rec.value}`,
    });
  }

  noteRangeRead(desc) {
    const key = stableString({
      fn: desc.fn, table: desc.table, class: desc.class, where: desc.whereText,
      frozen: desc.frozen, line: desc.line, branch: desc.branchText,
    });
    if (this._rangeKeys?.has(key)) return;
    if (!this._rangeKeys) this._rangeKeys = new Set();
    this._rangeKeys.add(key);
    this.rangeReads.push(desc);
    this.currentAttempt.rangeReads.push(desc);
  }

  // ---- 提交：OCC 全套校验 ----
  validate() {
    const conflicts = [];

    // 1) 点读版本核对
    for (const r of this.pointReads) {
      const current = this.store.committedVersion(r.table, r.id);
      if (current !== r.version) {
        conflicts.push({
          kind: 'point-read-stale', table: r.table, id: r.id, field: r.field,
          readVersion: r.version, currentVersion: current,
          text: `按编号读取的 ${r.table}#${r.id}${r.field ? '.' + r.field : ''} 版本已变化（${r.version} → ${current}）`,
        });
      }
    }

    // 2) 站点开关核对（open(group) 这类条件）
    for (const r of this.flagReads) {
      const now = this.store.flagState.get(r.flag) ?? false;
      if (now !== r.value) {
        conflicts.push({
          kind: 'flag-changed', flag: r.flag, readValue: r.value, currentValue: now,
          text: `站点开关 ${r.flag} 由 ${r.value} 变为 ${now}，条件必须重判`,
        });
      }
    }

    // 3) 范围谓词重新求值：幻读防护（“当时范围内没有别的占用”）。
    // 用只含已提交数据的视图，确保本事务自己的插入/修改不会被误判为谓词变化；
    // 真正要抓的是“别的事务”在范围内新增的占用。
    const committedView = new View(this.store, this.store.flagState, emptyBuffers(this.buffers));
    for (const desc of this.rangeReads) {
      const nowValue = evalRangeDescriptor(desc, committedView);
      if (!deepEqual(nowValue, desc.valueAtRead)) {
        conflicts.push({
          kind: 'predicate-changed',
          fn: desc.fn, table: desc.table, class: desc.class, where: desc.whereText,
          line: desc.line, branch: desc.branchText,
          readValue: desc.valueAtRead, currentValue: nowValue,
          text: `第 ${desc.line} 行的范围判定 ${describeDescriptor(desc)} 已变化：读取时 ${valueText(desc.valueAtRead)}，现在（只看他人已提交数据）${valueText(nowValue)}`,
        });
      }
    }

    // 4) 写-写冲突：别的已提交事务改过同一编号
    for (const [table, map] of this.buffers) {
      for (const [id, entry] of map) {
        const committed = this.store.tables.get(table).get(id);
        if (!entry.inserted && committed && committed.version !== entry.baseVersion) {
          conflicts.push({
            kind: 'write-write', table, id,
            baseVersion: entry.baseVersion, currentVersion: committed.version,
            text: `写入冲突：${table}#${id} 已被其他提交修改（版本 ${entry.baseVersion} → ${committed.version}）`,
          });
        }
      }
    }

    // 5) 声明式不变量（分组余额、同类器材上限、非负下界）。
    // 在“已提交 + 本事务写入”的假设状态上求值。
    const ownView = this.view();
    for (const inv of this.compiled.invariants) {
      const ok = evaluateExpr(inv.ast.expr, new Scope(new Map(), this, ownView));
      if (!truthy(ok)) {
        conflicts.push({
          kind: 'invariant', invariant: inv.name, text: `不变量 ${inv.text} 在本次写入后不成立`,
        });
      }
    }
    // 引擎级不可变下界：库存不得为负（即使脚本忘记写 require 也兜底）
    const slotBuf = this.buffers.get('slots');
    for (const [id, entry] of slotBuf) {
      const qty = entry.row.quantity;
      if (typeof qty === 'number' && qty < 0) {
        conflicts.push({
          kind: 'floor', table: 'slots', id, value: qty,
          text: `库存下界：slots#${id} 的 quantity 不能为负（当前假设值 ${qty}）`,
        });
      }
    }
    return conflicts;
  }

  // begin 后立即执行一次“纯读取决定”：在当前快照上跑脚本、缓冲写入并签出凭条，
  // 但不提交。这样两个重叠调拨会在同一旧快照上各自做出承诺，提交时才暴露幻读。
  async prepare() {
    if (this.prepared) return;
    await this.execute();
    this.prepared = true;
  }

  async commit({ maxRetries = 5 } = {}) {
    if (this.status !== 'pending') {
      throw new Error(`事务 ${this.label} 已处于 ${this.status} 状态，不能重复提交`);
    }
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        // 已在 begin 阶段做过决定的，第一次循环先复用；之后重试才重新执行。
        if (!(attempt === 1 && this.prepared)) await this.execute();
      } catch (error) {
        if (error instanceof TxAbort) {
          this.status = 'aborted';
          this.result = { status: 'aborted', reason: 'explicit', message: error.message, attempts: this.attempts };
          this.ledgerMark('void');
          return this.result;
        }
        this.status = 'aborted';
        this.result = { status: 'aborted', reason: 'error', message: error.message, attempts: this.attempts };
        this.ledgerMark('void');
        return this.result;
      }

      const conflicts = this.validate();
      if (conflicts.length === 0) {
        this.applyWrites();
        this.status = 'committed';
        this.settleVouchersOnCommit();
        this.store.commitLog.push({
          label: this.label, tx: this.ast.name, tick: this.store.logicalClock,
          pointReads: this.pointReads.map((r) => ({ ...r })),
          rangeReads: this.rangeReads.map((r) => ({ ...r })),
          flagReads: this.flagReads.map((r) => ({ ...r })),
          vouchers: this.voucherPlans.map((v) => ({ ...v })),
        });
        this.result = {
          status: 'committed', attempts: this.attempts.length,
          conflicts: [], vouchers: this.voucherPlans.map((v) => ({ ...v })),
        };
        return this.result;
      }

      this.lastConflict = conflicts;
      this.attempts[this.attempts.length - 1].conflicts = conflicts;
      if (attempt > maxRetries) {
        this.status = 'aborted';
        this.result = { status: 'aborted', reason: 'conflict', conflicts, attempts: this.attempts };
        this.ledgerMark('void');
        return this.result;
      }
      // 纯读取决定可以重新执行；账本中已签出的凭条编号保持不变，不会重复兑现。
      this.attempts[this.attempts.length - 1].retry = true;
    }
  }

  applyWrites() {
    for (const [table, map] of this.buffers) {
      const target = this.store.tables.get(table);
      for (const [id, entry] of map) {
        const existing = target.get(id);
        if (existing) {
          existing.row = { ...entry.row };
          existing.version += 1;
        } else {
          target.set(id, { row: { ...entry.row }, version: 1 });
        }
      }
    }
  }

  ledgerMark(state) {
    // 事务失败时，历次尝试签出但未兑现的凭条全部作废；成功时全部转为已承诺。
    for (const ledgerId of this.allVoucherLedgerIds) {
      this.store.ledger.mark(ledgerId, state, this.label);
    }
  }

  // 提交成功：最后一次尝试真正签出的凭条才是“可见承诺”，转 promised；
  // 早先尝试签出、但最终路径不再发出的凭条必须 void，绝不能凭旧动作再兑现一次。
  settleVouchersOnCommit() {
    const live = new Set(this.voucherPlans.map((p) => p.ledgerId));
    for (const ledgerId of this.allVoucherLedgerIds) {
      this.store.ledger.mark(ledgerId, live.has(ledgerId) ? 'promised' : 'void', this.label);
    }
  }

  inspect() {
    // 等待中的调拨：现在能否继续办理？哪些结果要在条件改变后重新确认？
    if (this.status !== 'pending') {
      return { status: this.status, committable: null, conflicts: [] };
    }
    const conflicts = this.validate();
    return {
      status: 'pending',
      committable: conflicts.length === 0,
      conflicts,
      pointReads: this.pointReads.map((r) => ({ ...r })),
      rangeReads: this.rangeReads.map((r) => ({
        fn: r.fn, table: r.table, class: r.class, where: r.whereText,
        line: r.line, branch: r.branchText,
      })),
      flagReads: this.flagReads.map((r) => ({ ...r })),
      voucherPlans: this.voucherPlans.map((v) => ({ ...v })),
    };
  }
}

// ---- 凭条账本 ----
// 状态：planned（已签出，尚未提交）→ promised（提交后待发放）→ accepted（发放口已收）
//       → acked（确认到达）；事务失败则 planned → void。
class VoucherLedger {
  constructor() {
    this.entries = new Map(); // ledgerId -> entry
    this.keys = new Map();    // 幂等键 -> ledgerId
    this.pendingAcks = [];    // 断线期间到达的确认
    this.gateConnected = true;
  }

  issue(label, voucher, args, idemKey) {
    const existing = this.keys.get(idemKey);
    if (existing) {
      const entry = this.entries.get(existing);
      return { ledgerId: entry.id, reused: true, state: entry.state };
    }
    const id = nextId('v');
    const seq = [...this.entries.values()].filter((e) => e.txLabel === label).length + 1;
    const display = `${label}-${seq}`;
    const entry = {
      id, display, txLabel: label, voucher, args: args.map(jsValue),
      idemKey, state: 'planned', history: [{ state: 'planned', tick: null }],
    };
    this.entries.set(id, entry);
    this.keys.set(idemKey, id);
    return { ledgerId: id, reused: false, state: 'planned', display };
  }

  mark(ledgerId, state, txLabel) {
    const entry = this.entries.get(ledgerId);
    if (!entry) throw new VoucherError(`未知凭条 ${ledgerId}`);
    // 已确认（acked）是终态，任何后续动作都不能把它改回其他状态。
    if (entry.state === 'acked') return;
    entry.state = state;
    entry.history.push({ state, tick: null, by: txLabel });
  }

  byDisplay(display) {
    for (const entry of this.entries.values()) {
      if (entry.display === display) return entry;
    }
    return null;
  }

  accept(display) {
    const entry = this.byDisplay(display);
    if (!entry) throw new VoucherError(`发放口收到未知凭条 ${display}`);
    if (entry.state === 'planned' || entry.state === 'void') {
      throw new VoucherError(`凭条 ${display} 状态为 ${entry.state}，发放口不能接收（只有提交后的承诺可兑现）`);
    }
    if (entry.state === 'accepted' || entry.state === 'acked') {
      return { duplicated: true, state: entry.state };
    }
    entry.state = 'accepted';
    entry.history.push({ state: 'accepted' });
    return { duplicated: false, state: 'accepted' };
  }

  ack(display) {
    const entry = this.byDisplay(display);
    if (!entry) throw new VoucherError(`未知凭条 ${display} 的确认`);
    if (entry.state === 'acked') return { duplicated: true, state: 'acked' };
    // 发放口断线，或确认早到（口还没收到）：排队等待，重连后补兑，绝不重复兑现。
    if (!this.gateConnected || entry.state !== 'accepted') {
      if (!this.pendingAcks.includes(display)) this.pendingAcks.push(display);
      return { queued: true, state: entry.state };
    }
    entry.state = 'acked';
    entry.history.push({ state: 'acked' });
    return { duplicated: false, state: 'acked' };
  }

  disconnectGate() {
    this.gateConnected = false;
  }
  reconnectGate() {
    this.gateConnected = true;
    const drained = [];
    const seen = new Set();
    while (this.pendingAcks.length) {
      const display = this.pendingAcks.shift();
      if (seen.has(display)) continue; // 断线期间重复到达的确认，幂等忽略
      seen.add(display);
      const entry = this.byDisplay(display);
      if (entry && entry.state === 'accepted') {
        entry.state = 'acked';
        entry.history.push({ state: 'acked', delayed: true });
        drained.push(display);
      }
    }
    return drained;
  }

  summary() {
    return [...this.entries.values()].map((e) => ({
      id: e.display, ledgerId: e.id, voucher: e.voucher, args: e.args,
      state: e.state, history: e.history.map((h) => h.state),
    }));
  }
}

// ---- 词法作用域 ----
class Scope {
  constructor(vars = new Map(), tx = null, viewOverride = null, branchPath = [], rowFields = null) {
    this.vars = vars;
    this.tx = tx;
    this.viewOverride = viewOverride;
    this.branchPath = branchPath;
    this.rowFields = rowFields; // 无别名范围谓词：裸标识符回退到当前行字段
    this.parent = null;
  }
  child(bindings, branchPath = this.branchPath, rowFields = this.rowFields) {
    const s = new Scope(new Map(bindings), this.tx, this.viewOverride, branchPath, rowFields);
    s.parent = this;
    return s;
  }
  lookup(name) {
    if (this.vars.has(name)) return this.vars.get(name);
    if (this.rowFields && Object.prototype.hasOwnProperty.call(this.rowFields, name)) {
      return this.rowFields[name];
    }
    if (this.parent) return this.parent.lookup(name);
    return undefined;
  }
  set(name, value) {
    this.vars.set(name, value);
  }
  effectiveView() {
    return this.viewOverride ?? this.tx?.view();
  }
}

// 行引用：字段访问自动登记点读；写入经事务缓冲。
class RowRef {
  constructor(tx, table, id, view) {
    this._tx = tx;
    this._table = table;
    this._id = id;
    this._view = view;
  }
  _row() {
    const row = this._view.get(this._table, this._id);
    if (!row) throw new TxAbort(`记录 ${this._table}#${this._id} 不存在`);
    return row;
  }
  field(field, opts = { track: true }) {
    if (this._tx && opts.track) this._tx.notePointRead(this._table, this._id, field);
    return this._row()[field];
  }
  setField(field, value) {
    if (!this._tx) throw new Error('只读视图不能写入');
    const buf = this._tx.bufferFor(this._table);
    const entry = buf.get(this._id);
    const row = entry ? { ...entry.row } : { ...this._row() };
    row[field] = value;
    if (entry) entry.row = row;
    else buf.set(this._id, { row, inserted: false, baseVersion: this._tx.store.committedVersion(this._table, this._id) });
  }
  plain() {
    return { ...this._row() };
  }
}

function jsValue(v) {
  if (v instanceof RowRef) return v.plain();
  return v;
}

function emptyBuffers(buffers) {
  const out = new Map();
  for (const table of buffers.keys()) out.set(table, new Map());
  return out;
}

// ---- 语句执行 ----
async function execStmt(st, scope, tx, attempt) {
  switch (st.kind) {
    case 'Require': {
      const ok = truthy(evaluateExpr(st.expr, scope));
      attempt.decisions.push({
        kind: 'require', line: st.line, passed: ok,
        text: `第 ${st.line} 行 require ${formatNode(st.expr)} => ${ok}`,
      });
      if (!ok) throw new TxAbort(`第 ${st.line} 行要求未满足：${formatNode(st.expr)}`, 'require-failed');
      return;
    }
    case 'Let':
      scope.set(st.name, evaluateExpr(st.value, scope));
      return;
    case 'ExprStmt':
      evaluateExpr(st.expr, scope);
      return;
    case 'Assign':
      assignTarget(st.target, evaluateExpr(st.value, scope), scope, tx);
      return;
    case 'Change': {
      const delta = toNumber(evaluateExpr(st.delta, scope), st.delta);
      const target = st.target;
      if (target.kind === 'Ident') {
        changeSlot(scope, target.name, delta, tx, st.line);
      } else if (target.kind === 'Member') {
        const ref = resolveMember(target, scope, tx);
        const current = toNumber(ref.row.field(target.field), target);
        ref.row.setField(target.field, current + delta);
      } else {
        throw new TxAbort(`第 ${st.line} 行 change 的目标必须是编号或字段`);
      }
      attempt.decisions.push({
        kind: 'change', line: st.line, delta,
        text: `第 ${st.line} 行 change ${formatNode(target)} by ${delta}`,
      });
      return;
    }
    case 'Insert': {
      const tableDef = tx.compiled.schema.tables.find((t) => (t.singular ?? t.name) === st.table);
      const table = tableDef?.name ?? st.table;
      const values = st.args.map((a) => evaluateExpr(a, scope));
      const defaults = insertDefaults(table);
      const cols = tableDef?.insertColumns ?? values.map((_, i) => `arg${i}`);
      const row = { ...defaults, ...values.reduce((acc, val, i) => {
        acc[cols[i]] = val;
        return acc;
      }, {}) };
      if (!row.id) row.id = nextId(table === 'reservations' ? 'r' : 'row');
      tx.bufferFor(table).set(row.id, { row, inserted: true, baseVersion: null });
      attempt.decisions.push({
        kind: 'insert', line: st.line, table, id: row.id,
        text: `第 ${st.line} 行向 ${table} 插入 ${row.id}`,
      });
      return;
    }
    case 'Voucher': {
      const args = st.args.map((a) => evaluateExpr(a, scope));
      const idemKey = `${tx.ast.name}:${st.voucher}:${args.map(stableString).join('|')}:${st.line}`;
      const issued = tx.store.ledger.issue(tx.label, st.voucher, args, idemKey);
      const plan = {
        ledgerId: issued.ledgerId, display: issued.display,
        voucher: st.voucher, args: args.map(jsValue), line: st.line, reused: issued.reused,
      };
      tx.voucherPlans.push(plan);
      tx.allVoucherLedgerIds.add(issued.ledgerId);
      attempt.vouchers.push({ ...plan, reused: issued.reused });
      attempt.decisions.push({
        kind: 'voucher', line: st.line, reused: issued.reused,
        text: `第 ${st.line} 行签出凭条 ${plan.display}（${st.voucher}）${issued.reused ? '，重试复用原编号' : ''}`,
      });
      return;
    }
    case 'If': {
      const cond = truthy(evaluateExpr(st.cond, scope));
      attempt.decisions.push({
        kind: 'branch', line: st.line, taken: cond ? 'then' : 'else',
        text: `第 ${st.line} 行条件 ${formatExpr(st.cond)} => ${cond}，走${cond ? ' then' : ' else'} 分支`,
      });
      const body = cond ? st.then : st.else;
      const path = [...scope.branchPath, {
        line: st.line, condText: formatExpr(st.cond), side: cond ? 'then' : 'else',
      }];
      const inner = scope.child([], path);
      if (body) for (const s of body) await execStmt(s, inner, tx, attempt);
      return;
    }
    case 'Foreach': {
      const collection = evaluateExpr(st.collection, scope);
      if (!Array.isArray(collection)) throw new TxAbort(`第 ${st.line} 行 foreach 需要集合`);
      for (const item of collection) {
        const child = scope.child([[st.name, item]]);
        for (const s of st.body) await execStmt(s, child, tx, attempt);
      }
      return;
    }
    case 'Abort':
      throw new TxAbort(st.message ?? `脚本在第 ${st.line} 行主动中止`);
    default:
      throw new Error(`未实现的语句 ${st.kind}`);
  }
}

// ---- 语句辅助 ----
function changeSlot(scope, slotId, delta, tx, line) {
  const id = String(scope.lookup(slotId) ?? slotId);
  tx.notePointRead('slots', id, 'quantity');
  const view = tx.view();
  const row = view.get('slots', id);
  if (!row) throw new TxAbort(`第 ${line} 行：柜格 ${id} 不存在`);
  const next = toNumber(row.quantity, { line }) + delta;
  tx.bufferFor('slots').set(id, {
    row: { ...row, quantity: next }, inserted: false,
    baseVersion: tx.store.committedVersion('slots', id),
  });
}

function assignTarget(target, value, scope, tx) {
  if (target.kind === 'Ident') {
    scope.set(target.name, value);
    return;
  }
  if (target.kind === 'Member') {
    const ref = resolveMember(target, scope, tx);
    ref.row.setField(target.field, value);
    return;
  }
  throw new TxAbort('赋值目标必须是变量或记录字段');
}

function resolveMember(node, scope, tx) {
  // 形如 slot.field：slot 通常是编号参数或 RowRef
  let value = evaluateExpr(node.object, scope, { raw: true });
  if (value instanceof RowRef) return { row: value, field: node.field };
  const id = String(value);
  if (tx) tx.notePointRead('slots', id, node.field);
  return { row: new RowRef(tx, 'slots', id, tx.view()), field: node.field };
}

function insertDefaults(table) {
  if (table === 'reservations') return { active: true };
  return {};
}

// ---- 表达式求值 ----
function evaluateExpr(node, scope, opts = {}) {
  switch (node.kind) {
    case 'Literal':
      return node.value;
    case 'Ident': {
      const v = scope.lookup(node.name);
      if (v === undefined) throw new TxAbort(`未定义的标识符 ${node.name}`);
      return v;
    }
    case 'Unary': {
      const v = evaluateExpr(node.arg, scope);
      if (node.op === 'not') return !truthy(v);
      return -toNumber(v, node);
    }
    case 'Binary': {
      if (node.op === 'and') return truthy(evaluateExpr(node.left, scope)) && truthy(evaluateExpr(node.right, scope));
      if (node.op === 'or') return truthy(evaluateExpr(node.left, scope)) || truthy(evaluateExpr(node.right, scope));
      const l = evaluateExpr(node.left, scope);
      const r = evaluateExpr(node.right, scope);
      switch (node.op) {
        case '+': return addLike(l, r);
        case '-': return toNumber(l, node) - toNumber(r, node);
        case '*': return toNumber(l, node) * toNumber(r, node);
        case '/': return toNumber(l, node) / toNumber(r, node);
        case '==': return looseEq(l, r);
        case '!=': return !looseEq(l, r);
        case '<': return toNumber(l, node) < toNumber(r, node);
        case '>': return toNumber(l, node) > toNumber(r, node);
        case '<=': return toNumber(l, node) <= toNumber(r, node);
        case '>=': return toNumber(l, node) >= toNumber(r, node);
        default: throw new Error(`未实现的运算符 ${node.op}`);
      }
    }
    case 'Member': {
      if (opts.raw) {
        const value = evaluateExpr(node.object, scope, { raw: true });
        if (value instanceof RowRef) {
          const tx = scope.tx;
          if (tx) tx.notePointRead(value._table, value._id, node.field);
          return value.field(node.field, { track: false });
        }
        // 类别糖不出现在普通 Member 求值路径
        throw new TxAbort(`不支持的字段访问 ${formatNode(node)}`);
      }
      const ref = resolveMember(node, scope, scope.tx);
      return ref.row.field(node.field);
    }
    case 'Call':
      return evalCall(node, scope);
    case 'Range':
      return evalRange(node, scope);
    default:
      throw new Error(`未实现的表达式 ${node.kind}`);
  }
}

function evalCall(node, scope) {
  const name = node.callee.kind === 'Ident' ? node.callee.name : null;
  const tx = scope.tx;
  const view = scope.effectiveView();

  if (name === 'get') {
    // 第一个参数是表名（标识符），不参与普通求值；第二个才是编号表达式。
    const [tableNode, idNode] = node.args;
    const table = tableNode.kind === 'Ident' ? tableNode.name : evaluateExpr(tableNode, scope);
    const idVal = String(evaluateExpr(idNode, scope));
    if (tx) tx.notePointRead(table, idVal, null);
    const row = view.get(table, idVal);
    if (!row) throw new TxAbort(`第 ${node.line} 行：记录 ${table}#${idVal} 不存在`);
    return new RowRef(tx, table, idVal, view);
  }

  const args = node.args.map((a) => evaluateExpr(a, scope));
  if (name === 'open') {
    const group = String(args[0]);
    if (tx) tx.noteFlagRead(group);
    return view.flag(group);
  }
  if (name === 'quantity') {
    let ref = args[0];
    // 既支持 quantity(slotRow)，也支持 quantity(slotId) 这种按编号读取
    if (!(ref instanceof RowRef)) {
      const id = String(ref);
      if (tx) tx.notePointRead('slots', id, 'quantity');
      const row = view.get('slots', id);
      if (!row) throw new TxAbort(`第 ${node.line} 行：柜格 ${id} 不存在`);
      ref = new RowRef(tx, 'slots', id, view);
    }
    if (tx) tx.notePointRead(ref._table, ref._id, 'quantity');
    return toNumber(ref.field('quantity', { track: false }), node);
  }
  // 查询结果方法：.count()/.sum(field)/.all()/.first()/.ids()/.none()
  if (node.callee.kind === 'Member') {
    const collection = evaluateExpr(node.callee.object, scope);
    if (collection instanceof QueryResult) return collection.invoke(node.callee.field, args, scope);
  }
  throw new TxAbort(`未知函数 ${name ?? formatNode(node.callee)}`);
}

class QueryResult {
  constructor(rows, descriptor, scope) {
    this.rows = rows;
    this.descriptor = descriptor;
    this.scope = scope;
  }
  invoke(method, args) {
    switch (method) {
      case 'all': return this.rows.map((r) => r.ref);
      case 'first': return this.rows[0]?.ref ?? null;
      case 'count': return this.rows.length;
      case 'ids': return this.rows.map((r) => r.id);
      case 'none': return this.rows.length === 0;
      case 'sum': {
        const field = typeof args[0] === 'string' ? args[0] : null;
        return this.rows.reduce((acc, r) => acc + toNumber(field ? r.row[field] : r.row.quantity, {}), 0);
      }
      default:
        throw new TxAbort(`未知的查询方法 ${method}`);
    }
  }
}

function evalRange(node, scope) {
  const tx = scope.tx;
  const view = scope.effectiveView();
  const alias = node.source.alias;
  const rows = matchRows(node.source, view);

  const matched = [];
  for (const row of rows) {
    let inner = scope;
    if (alias) {
      inner = scope.child([[alias, new RowRef(tx, row.table, row.id, view)]]);
    } else {
      // 无别名：裸标识符（group、active 等）回退到当前行字段
      inner = scope.child([], scope.branchPath, row.row);
    }
    const ok = node.where ? truthy(evaluateExpr(node.where, inner)) : true;
    if (ok) matched.push({ ...row, ref: new RowRef(tx, row.table, row.id, view) });
  }

  // 登记范围谓词读（提交时重求值）
  const descriptor = buildDescriptor(node, matched, scope, view);
  if (tx) tx.noteRangeRead(descriptor);

  const result = new QueryResult(matched, descriptor, scope);
  return aggregate(node.fn, result, node, scope);
}

function aggregate(fn, result, node, scope) {
  switch (fn) {
    case 'none': return result.invoke('none');
    case 'count': return result.invoke('count');
    case 'all': return result.invoke('all');
    case 'first': return result.invoke('first');
    case 'sum': {
      const field = node.source.kind === 'ClassSugar' ? node.source.field : 'quantity';
      return result.invoke('sum', [field]);
    }
    case 'min':
      return result.rows.length ? Math.min(...result.rows.map((r) => toNumber(r.row.quantity, node))) : null;
    case 'max':
      return result.rows.length ? Math.max(...result.rows.map((r) => toNumber(r.row.quantity, node))) : null;
    default:
      throw new TxAbort(`未知聚合 ${fn}`);
  }
}

function matchRows(source, view) {
  if (source.kind === 'ClassSugar') {
    return view.all('slots')
      .filter((row) => row.class === source.className)
      .map((row) => ({ table: 'slots', id: row.id, row }));
  }
  return view.all(source.table).map((row) => ({ table: source.table, id: row.id, row }));
}

function buildDescriptor(node, matched, scope, view) {
  // 把外层变量在读取时的值固化进谓词闭包与说明文本。
  // 无别名时，裸行字段（group、active 等）不冻结，由每次重求值时取当前行。
  const alias = node.source.alias;
  const rowFieldNames = new Set(
    alias ? [] : matched.flatMap((m) => Object.keys(m.row)),
  );
  const frozen = new Map();
  if (node.where) collectIdents(node.where).forEach((name) => {
    if (alias === name || rowFieldNames.has(name)) return;
    const v = scope.lookup(name);
    if (v !== undefined && !(v instanceof RowRef)) frozen.set(name, jsValue(v));
  });
  const whereAst = node.where;
  const valueAtRead = snapshotAggregate(node.fn, matched);

  const reevaluate = (v) => {
    const rows = matchRows(node.source, v);
    const out = [];
    for (const row of rows) {
      let inner = new Scope(new Map(frozen), null, v);
      if (alias) inner = inner.child([[alias, new RowRef(null, row.table, row.id, v)]]);
      else inner = inner.child([], [], row.row);
      const ok = whereAst ? truthy(evaluateExpr(whereAst, inner)) : true;
      if (ok) out.push({ ...row, ref: new RowRef(null, row.table, row.id, v) });
    }
    return snapshotAggregate(node.fn, out);
  };

  return {
    fn: node.fn,
    table: node.source.kind === 'TableRef' ? node.source.table : 'slots',
    class: node.source.kind === 'ClassSugar' ? node.source.className : null,
    field: node.source.kind === 'ClassSugar' ? node.source.field : null,
    alias,
    whereAst,
    frozen: [...frozen.entries()],
    whereText: node.where ? formatNode(node.where) : null,
    line: node.line,
    branchText: scope.branchPath.length
      ? scope.branchPath
        .map((b) => `${b.side === 'then' ? '满足' : '不满足'}第 ${b.line} 行条件（${b.condText}）`)
        .join('，且 ')
      : '事务主路径',
    valueAtRead,
    matchedIds: matched.map((m) => m.id),
    reevaluate,
  };
}

function evalRangeDescriptor(desc, view) {
  return desc.reevaluate(view);
}

function snapshotAggregate(fn, matched) {
  switch (fn) {
    case 'none': return matched.length === 0;
    case 'count': return matched.length;
    case 'all': return matched.map((m) => m.id).sort();
    case 'first': return matched[0]?.id ?? null;
    case 'sum': return matched.reduce((acc, m) => acc + toNumber(m.row.quantity, {}), 0);
    case 'min': return matched.length ? Math.min(...matched.map((m) => toNumber(m.row.quantity, {}))) : null;
    case 'max': return matched.length ? Math.max(...matched.map((m) => toNumber(m.row.quantity, {}))) : null;
    default: return matched.map((m) => m.id);
  }
}

function collectIdents(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.kind === 'Ident') out.add(node.name);
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (Array.isArray(v)) v.forEach((c) => collectIdents(c, out));
    else if (v && typeof v.kind === 'string') collectIdents(v, out);
  }
  return out;
}

// ---- 小工具 ----
function truthy(v) {
  return !!v;
}
function toNumber(v, node) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
  throw new TxAbort(`第 ${node?.line ?? '?'} 行：期望数字，实际 ${JSON.stringify(v)}`);
}
function addLike(l, r) {
  if (typeof l === 'string' || typeof r === 'string') return String(l) + String(r);
  return toNumber(l, {}) + toNumber(r, {});
}
function looseEq(l, r) {
  if (l instanceof RowRef || r instanceof RowRef) return l === r;
  return String(l) === String(r) || l === r;
}
function deepEqual(a, b) {
  return stableString(a) === stableString(b);
}
function stableString(v) {
  if (Array.isArray(v)) return `[${v.map(stableString).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableString(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}
function formatNode(node) {
  return formatExpr(node);
}

function valueText(v) {
  if (Array.isArray(v)) return `[${v.join(', ')}]`;
  return String(v);
}
function describeDescriptor(desc) {
  const src = desc.class ? `${desc.class}.${desc.field ?? ''}` : desc.table;
  return `${desc.fn}(${src}${desc.whereText ? ` where ${desc.whereText}` : ''})`;
}

export { View, RowRef, Scope, evaluateExpr };
