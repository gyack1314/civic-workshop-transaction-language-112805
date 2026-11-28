// 按 episodes.json 的逻辑时间执行一整局事件。
//
// 事件：
//   [t, "begin",      名, 操作, ...参数]  开启一个待提交调拨（快照隔离）
//   [t, "commit",     名]                 OCC 提交，冲突则自动重试纯读取决定
//   [t, "accept",     "gate", 凭条编号]   模拟发放口接收凭条
//   [t, "ack",        "gate", 凭条编号]   确认到达（重复确认幂等）
//   [t, "disconnect", "gate"]             发放口断线，确认排队
//   [t, "restart",    "store"]            站点重启：待办按新库存重判，账本保留
//   [t, "close",      组名]               关闭一个分组（open() 条件变化）

import { readFile } from 'node:fs/promises';
import { Store } from './runtime.mjs';
import { SCHEMA, fixtureFromDefault } from './schema.mjs';

export async function loadEpisodeInputs(inputsDir) {
  const read = async (name) => JSON.parse(await readFile(new URL(name, inputsDir)));
  return {
    defaults: await read('defaults.json'),
    episodes: await read('episodes.json'),
  };
}

export async function runEpisode(name, compiled, defaults, episodes, options = {}) {
  const fixtureName = episodeFixture(name);
  const fixture = defaults.fixtures[fixtureName];
  if (!fixture) throw new Error(`defaults.json 缺少夹具 ${fixtureName}`);
  const flags = new Map(Object.entries(defaults.groupOpen ?? {}).map(([g, v]) => [g, Boolean(v)]));
  const store = new Store(SCHEMA, fixtureFromDefault(fixture), flags);
  const pending = new Map(); // label -> tx
  const trace = [];
  const log = (time, kind, text, extra = {}) => trace.push({ time, kind, text, ...extra });

  const events = [...(episodes[name] ?? [])].sort((a, b) => a[0] - b[0]);
  for (const event of events) {
    const [time, action, ...rest] = event;
    switch (action) {
      case 'begin': {
        // 事件结构：[t, "begin", label, txName, ...显式参数]
        // 约定：调拨 label（如 a）同时作为事务的第一个业务参数
        // （reserve(name, slot) 中 name 即预约人 label）。
        const [label, txName, ...explicitParams] = rest;
        const txEntry = compiled.transactions.get(txName);
        if (!txEntry) throw new Error(`事件流引用了未编译事务 ${txName}`);
        const params = txEntry.ast.params.length === explicitParams.length + 1
          ? [label, ...explicitParams]
          : explicitParams;
        const tx = store.begin(compiled, txName, params, label);
        pending.set(label, tx);
        // 在 begin 的逻辑时刻立即做出纯读取决定（快照隔离），提交留到 commit 事件。
        try {
          await tx.prepare();
          log(time, 'begin', `${time}: begin ${label} = ${txName}(${params.join(', ')})，快照 tick=${tx.snapshot.tick} 上完成决定，等待提交`);
        } catch (error) {
          log(time, 'begin-abort', `${time}: begin ${label} 的决定阶段即中止：${error.message}`, { error: error.message });
        }
        break;
      }
      case 'commit': {
        const [label] = rest;
        const tx = pending.get(label);
        if (!tx) throw new Error(`事件流错误：未知调拨 ${label}`);
        const result = await tx.commit({ maxRetries: options.maxRetries ?? 5 });
        pending.delete(label);
        if (result.status === 'committed') {
          const retryNote = result.attempts > 1 ? `，重试 ${result.attempts - 1} 次后通过` : '';
          log(time, 'commit-ok', `${time}: commit ${label} 成功${retryNote}`, { label, result, attempts: tx.attempts });
        } else {
          log(time, 'commit-fail', `${time}: commit ${label} 失败（${result.reason}）`, { label, result, attempts: tx.attempts });
          for (const c of result.conflicts ?? []) {
            log(time, 'conflict', `    冲突原因：${c.text}`, { conflict: c });
          }
        }
        break;
      }
      case 'accept': {
        const [, display] = rest;
        try {
          const r = store.ledger.accept(display);
          log(time, 'accept', `${time}: 发放口接收 ${display}${r.duplicated ? '（重复接收，幂等忽略）' : ''}`, r);
        } catch (error) {
          log(time, 'accept-error', `${time}: 发放口拒绝 ${display}：${error.message}`, { error: error.message });
        }
        break;
      }
      case 'ack': {
        const [, display] = rest;
        try {
          const r = store.ledger.ack(display);
          if (r.queued) {
            log(time, 'ack-queued', `${time}: ${display} 的确认早到/口离线，进入排队，不重复兑现`, r);
          } else {
            log(time, 'ack', `${time}: ${display} 确认${r.duplicated ? '重复，幂等忽略' : '完成'}`, r);
          }
        } catch (error) {
          log(time, 'ack-error', `${time}: ${display} 确认被拒：${error.message}`, { error: error.message });
        }
        break;
      }
      case 'disconnect':
        store.ledger.disconnectGate();
        log(time, 'disconnect', `${time}: 模拟发放口断线，后续确认排队`);
        break;
      case 'restart': {
        // 站点重启：发放口恢复连接，断线期间排队的确认在此补兑（幂等、不重复）。
        const drained = store.ledger.reconnectGate();
        const rechecks = [];
        for (const [label, tx] of pending) {
          const info = tx.inspect();
          rechecks.push({ label, committable: info.committable, conflicts: info.conflicts });
        }
        log(
          time,
          'restart',
          `${time}: 站点重启，库存以当前已提交状态为准；${pending.size} 个待办重新判定，凭条账本完整保留` +
          (drained.length ? `；补兑排队确认 ${drained.join('、')}` : ''),
          { rechecks, drained },
        );
        break;
      }
      case 'close': {
        const [group] = rest;
        const before = store.flagState.get(group) ?? false;
        store.flagState.set(group, false);
        if (before === false) {
          log(time, 'close', `${time}: 分组 ${group} 本就处于关闭状态，开关无变化；依赖 open(${group}) 的决定仍按关闭判定`, { group, changed: false });
        } else {
          log(time, 'close', `${time}: 分组 ${group} 关闭（open 由 true 变为 false），待办中依赖该开关的决定需要重判`, { group, changed: true });
        }
        break;
      }
      default:
        throw new Error(`未知事件 ${action}`);
    }
  }

  return {
    name,
    store,
    trace,
    pending: [...pending.entries()].map(([label, tx]) => ({ label, inspect: tx.inspect(), tx })),
    state: snapshotState(store),
  };
}

function episodeFixture(name) {
  // phantom 使用 reserve 初始状态，bounds 使用 increase，closed 使用 closed
  const map = { phantom: 'reserve', bounds: 'increase', closed: 'closed' };
  return map[name] ?? name;
}

function snapshotState(store) {
  return {
    slots: store.committedRows('slots'),
    reservations: store.committedRows('reservations'),
    flags: [...store.flagState.entries()],
    vouchers: store.ledger.summary(),
  };
}
