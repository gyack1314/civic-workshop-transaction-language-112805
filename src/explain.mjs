// 解释器：把静态分析与运行痕迹转成管理员能读的中文说明。
//
// 回答四类问题：
//   explainPlan       —— 每条路径的决定依赖哪些记录 / 哪些“范围内无占用”谓词；
//   explainCommit     —— 一个承诺为何仍然成立（提交时逐项核对的结果）；
//   explainParallel   —— 两个脚本为什么能并行，或为什么必须重判；
//   explainRecheck    —— 条件变化后，哪些结果必须重新确认。


export function explainPlan(compiled, txName) {
  const entry = compiled.transactions.get(txName);
  if (!entry) throw new Error(`未编译的事务 ${txName}`);
  const { analysis, ast } = entry;
  const lines = [];
  lines.push(`事务 ${txName}(${ast.params.join(', ')}) 的依赖解释（静态编译结果）：`);

  if (analysis.rangeReads.length) {
    lines.push('范围选择 / 谓词读取（防幻读，提交时按当时快照重新求值）：');
    for (const r of analysis.rangeReads) {
      const target = r.class ? `类别 ${r.class}（slots）` : `表 ${r.table}`;
      lines.push(
        `  · 第 ${r.line} 行 ${r.fn} 作用于${target}` +
        `${r.where ? `，谓词 ${r.where}` : '，无条件'}；路径：${r.branch}`,
      );
    }
  }
  if (analysis.pointReads.length) {
    lines.push('按编号的条件读取（提交时核对记录版本）：');
    for (const r of analysis.pointReads) {
      lines.push(
        `  · 第 ${r.line} 行读取 ${r.table}#${r.id}` +
        `${r.field ? '.' + r.field : ''}；路径：${r.branch}`,
      );
    }
  }
  if (analysis.flagReads.length) {
    lines.push('站点开关读取（关闭/开放变化后必须重判）：');
    for (const r of analysis.flagReads) {
      lines.push(`  · 第 ${r.line} 行 open(${r.flag})；路径：${r.branch}`);
    }
  }
  if (analysis.writes.length) {
    lines.push('写入与分组影响：');
    for (const w of analysis.writes) {
      const detail = w.kind === 'insert'
        ? `向 ${w.table} 插入新记录`
        : `${w.kind} 写入 ${w.table}（目标 ${w.target}）`;
      lines.push(`  · 第 ${w.line} 行${detail}；路径：${w.branch}`);
    }
  }
  if (analysis.vouchers.length) {
    lines.push('提交后才可兑现的发放凭条：');
    for (const v of analysis.vouchers) {
      lines.push(`  · 第 ${v.line} 行 ${v.kind}(${v.args.join(', ')})；路径：${v.branch}`);
    }
  }
  if (compiled.invariants.length) {
    lines.push('提交时还要满足的声明式不变量：');
    for (const inv of compiled.invariants) lines.push(`  · ${inv.text}`);
  }
  return lines.join('\n');
}

export function explainCommit(result, tx) {
  const lines = [];
  lines.push(`调拨 ${tx.label}（事务 ${tx.ast.name}）提交解释：`);
  if (result.status !== 'committed') {
    lines.push(`  结果：${result.status}，承诺未生效。`);
    for (const c of result.conflicts ?? []) lines.push(`  冲突：${c.text}`);
    return lines.join('\n');
  }
  lines.push(`  结果：已提交，共经历 ${result.attempts} 次尝试。`);
  const last = tx.attempts[tx.attempts.length - 1];
  lines.push(`  最后一次尝试登记的决定：`);
  for (const d of last.decisions) lines.push(`    - ${d.text}`);
  lines.push('  承诺为何仍然成立（提交时四项核对全部通过）：');
  lines.push(`    1) 点读 ${tx.pointReads.length} 项，版本号与 begin 时一致；`);
  lines.push(`    2) 范围谓词 ${tx.rangeReads.length} 项，在“假设本次写入”的状态下重新求值，结果未变；`);
  lines.push(`    3) 写-写冲突检查通过，没有别的已提交调拨改过同一编号；`);
  lines.push(`    4) 声明式不变量与库存非负下界全部成立。`);
  if (tx.rangeReads.length) {
    lines.push('  谓词凭据明细：');
    for (const r of tx.rangeReads) {
      lines.push(
        `    - 第 ${r.line} 行 ${r.fn}(${r.class ?? r.table}` +
        `${r.whereText ? ` where ${r.whereText}` : ''}) 读取时值=${valueText(r.valueAtRead)}` +
        `，路径：${r.branchText}`,
      );
    }
  }
  if (result.vouchers?.length) {
    lines.push('  已转为“已承诺、待发放”的凭条：');
    for (const v of result.vouchers) {
      lines.push(`    - ${v.display}：${v.voucher}(${v.args.map(String).join(', ')})`);
    }
  }
  return lines.join('\n');
}

// 静态 + 具体参数混合判定：说明两个待办调拨能否并行提交。
export function explainParallel(compiled, txNameA, paramsA, txNameB, paramsB, store = null) {
  const a = compiled.transactions.get(txNameA);
  const b = compiled.transactions.get(txNameB);
  if (!a || !b) throw new Error('并行解释需要两个已编译事务');
  const bindA = bindParams(a.ast, paramsA);
  const bindB = bindParams(b.ast, paramsB);
  const lines = [`并行判定：${txNameA}(${paramsA.join(', ')}) 与 ${txNameB}(${paramsB.join(', ')})`];
  const blockers = [];

  // 1) 写-写：同一编号
  const writeIdsA = concreteWriteIds(a.analysis, bindA);
  const writeIdsB = concreteWriteIds(b.analysis, bindB);
  for (const id of intersect(writeIdsA, writeIdsB)) {
    blockers.push(`两个调拨都要写 slots#${id}，写-写冲突，不能并行`);
  }

  // 2) 谓词-写：A 的范围谓词是否会被 B 的插入/修改破坏
  for (const [reader, writer, rb] of [[a, b, bindB], [b, a, bindA]]) {
    for (const r of reader.analysis.rangeReads) {
      for (const w of writer.analysis.writes) {
        if (predicateCouldObserve(r, w, rb, store)) {
          blockers.push(
            `${reader.ast.name} 第 ${r.line} 行依赖范围判定（${describeStatic(r)}），` +
            `${writer.ast.name} 第 ${w.line} 行的写入可能改变该范围，提交时必须重判`,
          );
        }
      }
    }
  }

  // 3) 共享不变量：分组余额不能只比对写入编号
  const invText = compiled.invariants.map((i) => i.text);
  const groupsA = touchedGroups(a.analysis, bindA, store);
  const groupsB = touchedGroups(b.analysis, bindB, store);
  const sharedGroups = intersect(groupsA, groupsB);
  if (sharedGroups.length && invText.some((t) => t.includes('sum') || t.includes('count'))) {
    blockers.push(
      `两个调拨影响同一分组 ${sharedGroups.join('、')} 的聚合余额（${invText.join('；')}），` +
      '即使写的是不同柜格，也要串行重判',
    );
  }

  if (!blockers.length) {
    lines.push('结论：可以并行。两者的点读编号、范围谓词与分组余额互不相交，任一次序提交都得到相同结果。');
    lines.push(`  ${txNameA} 写编号：${writeIdsA.join(', ') || '无'}；${txNameB} 写编号：${writeIdsB.join(', ') || '无'}`);
    return { parallel: true, reasons: lines.slice(1), blockers: [] };
  }
  lines.push('结论：不能直接并行，需要在提交时重判（后提交者可能重试）：');
  for (const blk of blockers) lines.push(`  - ${blk}`);
  return { parallel: false, reasons: lines.slice(1), blockers };
}

// 等待中的调拨：条件变化后哪些决定必须重新确认。
export function explainRecheck(tx) {
  const info = tx.inspect();
  const lines = [`调拨 ${tx.label} 当前状态检查：`];
  if (info.status !== 'pending') {
    lines.push(`  已结束（${info.status}），无需再判。`);
    return { committable: null, lines };
  }
  lines.push(info.committable ? '  现在仍可继续办理（所有依据仍然成立）。' : '  现在不能直接提交，依据已变化，必须重判：');
  for (const c of info.conflicts) lines.push(`  - ${c.text}`);
  lines.push('  本次决定依赖、条件变化时需重新确认的依据：');
  for (const r of info.rangeReads ?? []) {
    lines.push(`    · 范围谓词：第 ${r.line} 行 ${r.fn}(${r.class ?? r.table}${r.where ? ` where ${r.where}` : ''})（${r.branch}）`);
  }
  for (const r of info.pointReads ?? []) {
    lines.push(`    · 点读：${r.table}#${r.id}${r.field ? '.' + r.field : ''} @版本${r.version}`);
  }
  for (const f of info.flagReads ?? []) {
    lines.push(`    · 站点开关：open(${f.flag})=${f.value}`);
  }
  if (info.voucherPlans?.length) {
    lines.push('  已签出但尚未提交的凭条（提交失败会作废，编号不会被复用成第二次兑现）：');
    for (const v of info.voucherPlans) lines.push(`    · ${v.display} ${v.voucher}`);
  }
  return { committable: info.committable, conflicts: info.conflicts, lines };
}

// ---- 辅助 ----
function bindParams(ast, params) {
  return new Map(ast.params.map((p, i) => [p, params[i]]));
}
// 写入目标若是参数，解析成具体柜号。change 的目标标识符可能对应任意位置的参数，
// 因此按绑定表逐个匹配，而不是假定第一个参数就是柜号。
function concreteWriteIds(analysis, bind) {
  const ids = new Set();
  for (const w of analysis.writes) {
    if (w.kind === 'insert' || w.table !== 'slots') continue;
    const m = w.target.match(/^([A-Za-z_]\w*)$/);
    if (m && bind.has(m[1])) ids.add(String(bind.get(m[1])));
  }
  return [...ids];
}
function intersect(a, b) {
  return a.filter((x) => b.includes(x));
}
// 解析一次调拨实际触及的分组：写入柜格所属分组 + 谓词里硬编码的分组。
function touchedGroups(analysis, bind, store) {
  const groups = new Set();
  for (const id of concreteWriteIds(analysis, bind)) {
    const row = store?.committedGet('slots', id);
    if (row?.group) groups.add(row.group);
  }
  for (const r of analysis.rangeReads) {
    const gm = r.where?.match(/group\s*==?\s*"([^"]+)"/);
    if (gm) groups.add(gm[1]);
  }
  return [...groups];
}
function predicateCouldObserve(r, w, bind, store) {
  // 插入新预约：任何作用于同表的谓词都可能被影响（幻读）
  if (w.kind === 'insert') return r.table === w.table;
  // 修改柜格：类别糖或同表谓词可能观察到
  if (r.class || r.table === 'slots') {
    const id = bindTarget(w, bind);
    if (!id) return true; // 无法静态确定具体编号，保守判定需重判
    if (!store) return true;
    const row = store.committedGet('slots', id);
    if (!row) return true;
    if (r.class && row.class === r.class) return true;
    const gm = r.where?.match(/group\s*==?\s*"([^"]+)"/);
    if (gm && row.group === gm[1]) return true;
    if (!gm && !r.class) return true;
  }
  return false;
}
function bindTarget(w, bind) {
  const m = w.target.match(/^([A-Za-z_]\w*)$/);
  return m && bind.has(m[1]) ? String(bind.get(m[1])) : null;
}
function describeStatic(r) {
  return `${r.fn}(${r.class ? r.class + (r.field ? '.' + r.field : '') : r.table}${r.where ? ` where ${r.where}` : ''})`;
}
function valueText(v) {
  if (Array.isArray(v)) return `[${v.join(', ')}]`;
  return String(v);
}

export function explainVouchers(store) {
  const lines = ['凭条账本（区分“未发出”与“已发未确认”）：'];
  const label = {
    planned: '已签出未提交（承诺尚未成立）',
    void: '已作废（事务失败，未发出）',
    promised: '已承诺待发放（提交成功，发放口未收）',
    accepted: '发放口已收，等待确认（已发未确认）',
    acked: '已确认兑现',
  };
  for (const e of store.ledger.summary()) {
    lines.push(`  · ${e.id} [${e.voucher}(${e.args.map(String).join(', ')})]：${label[e.state]}，轨迹 ${e.history.join(' → ')}`);
  }
  return lines.join('\n');
}
