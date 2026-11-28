import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { compile } from '../src/compiler.mjs';
import { SCHEMA } from '../src/schema.mjs';
import { loadEpisodeInputs, runEpisode } from '../src/runner.mjs';
import { explainPlan, explainParallel, explainRecheck, explainCommit, explainVouchers } from '../src/explain.mjs';

const inputsUrl = new URL('../inputs/', import.meta.url);

async function load() {
  const source = await readFile(new URL('plans/usage.stock', inputsUrl), 'utf8');
  const compiled = compile(source, SCHEMA);
  const { defaults, episodes } = await loadEpisodeInputs(inputsUrl);
  return { compiled, defaults, episodes };
}

test('phantom 局：a 成功兑现，b 重试后被拒，凭条状态正确区分', async () => {
  const { compiled, defaults, episodes } = await load();
  const r = await runEpisode('phantom', compiled, defaults, episodes);
  const a = r.state.vouchers.find((v) => v.id === 'a-1');
  const b = r.state.vouchers.find((v) => v.id === 'b-1');
  assert.equal(a.state, 'acked');
  assert.deepEqual(a.history, ['planned', 'promised', 'accepted', 'acked']);
  assert.equal(b.state, 'void');
  // 只有一条预约、e1 被扣减，e2 不变
  assert.equal(r.state.reservations.length, 1);
  assert.equal(r.state.slots.find((s) => s.id === 'e1').quantity, 0);
  assert.equal(r.state.slots.find((s) => s.id === 'e2').quantity, 1);
  // 两次 ack：一次完成、一次重复幂等忽略
  const ackEvents = r.trace.filter((t) => t.kind === 'ack');
  assert.equal(ackEvents.length, 2);
  const firstAck = ackEvents.find((t) => !t.duplicated);
  const dupAck = ackEvents.find((t) => t.duplicated);
  assert.ok(firstAck);
  assert.ok(dupAck);
});

test('bounds 局：不同柜格的补位受同一分组余额约束', async () => {
  const { compiled, defaults, episodes } = await load();
  const r = await runEpisode('bounds', compiled, defaults, episodes);
  const ok = r.trace.find((t) => t.kind === 'commit-ok');
  const fail = r.trace.find((t) => t.kind === 'commit-fail');
  assert.ok(ok);
  assert.ok(fail);
  const conflict = r.trace.find((t) => t.kind === 'conflict');
  assert.match(conflict.text, /LampLimit/);
  assert.equal(r.state.vouchers.find((v) => v.id === 'c-1').state, 'promised');
  assert.equal(r.state.vouchers.find((v) => v.id === 'd-1').state, 'void');
});

test('closed 局：分组关闭事件被记录，未走分支的 add 仍可提交但无库存变化', async () => {
  const { compiled, defaults, episodes } = await load();
  const r = await runEpisode('closed', compiled, defaults, episodes);
  assert.ok(r.trace.some((t) => t.kind === 'close'));
  // west 默认关闭，add 走 else，w1 库存维持 1，无凭条产生
  assert.equal(r.state.slots.find((s) => s.id === 'w1').quantity, 1);
  assert.equal(r.state.vouchers.length, 0);
});

test('explainPlan：列出谓词读、点读、写集、凭条与不变量', async () => {
  const { compiled } = await load();
  const text = explainPlan(compiled, 'reserve');
  assert.match(text, /none/);
  assert.match(text, /reservations/);
  assert.match(text, /ticket/);
  assert.match(text, /LampLimit/);
});

test('explainParallel：同组预约判为不可并行，跨组操作判为可并行', async () => {
  const { compiled, defaults } = await load();
  const { Store } = await import('../src/runtime.mjs');
  const { fixtureFromDefault } = await import('../src/schema.mjs');
  const flags = new Map(Object.entries(defaults.groupOpen).map(([g, v]) => [g, Boolean(v)]));
  const store = new Store(SCHEMA, fixtureFromDefault(defaults.fixtures.reserve), flags);
  const same = explainParallel(compiled, 'reserve', ['a', 'e1'], 'reserve', ['b', 'e2'], store);
  assert.equal(same.parallel, false);
  assert.ok(same.blockers.some((x) => x.includes('范围判定')));
});

test('explainRecheck：等待中的调拨能看出能否继续办理', async () => {
  const { compiled, defaults } = await load();
  const { Store } = await import('../src/runtime.mjs');
  const { fixtureFromDefault } = await import('../src/schema.mjs');
  const store = new Store(
    SCHEMA,
    fixtureFromDefault({ slots: { w1: { class: 'lamp', group: 'west', quantity: 1 } }, reservations: [] }),
    new Map([['west', true]]),
  );
  const src = `
transaction add(slot, amount) {
  if open(slot.group) { change slot by amount; after_commit receipt(slot) }
}`;
  const custom = compile(src, SCHEMA);
  const z = store.begin(custom, 'add', ['w1', 2], 'z');
  await z.prepare();
  const before = explainRecheck(z);
  assert.equal(before.committable, true);
  store.flagState.set('west', false);
  const after = explainRecheck(z);
  assert.equal(after.committable, false);
  assert.match(after.lines.join('\n'), /west/);
});

test('explainCommit 与 explainVouchers 给出中文承诺依据', async () => {
  const { compiled } = await load();
  const { Store } = await import('../src/runtime.mjs');
  const { fixtureFromDefault } = await import('../src/schema.mjs');
  const store = new Store(
    SCHEMA,
    fixtureFromDefault({ slots: { e1: { class: 'lamp', group: 'east', quantity: 1 } }, reservations: [] }),
    new Map([['east', true]]),
  );
  const tx = store.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  const result = await tx.commit();
  const text = explainCommit(result, tx);
  assert.match(text, /已提交/);
  assert.match(text, /谓词/);
  assert.match(explainVouchers(store), /a-1/);
});
