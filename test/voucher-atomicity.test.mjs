import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compile } from '../src/compiler.mjs';
import { Store, VoucherError } from '../src/runtime.mjs';
import { SCHEMA, fixtureFromDefault } from '../src/schema.mjs';

const src = `
invariant LampLimit: sum(lamp.quantity where group = "east") <= 3
transaction reserve(name, slot) {
  require none(reservations where group = "east" and active)
  require quantity(slot) > 0
  change slot by -1
  insert reservation(name, "east")
  after_commit ticket(name, slot)
}
transaction transfer(fromSlot, toSlot, amount) {
  require quantity(fromSlot) >= amount
  require get(slots, toSlot).group == get(slots, fromSlot).group
  change fromSlot by (0 - amount)
  change toSlot by amount
  after_commit transfer_receipt(fromSlot, toSlot, amount)
}`;

function store() {
  return new Store(
    SCHEMA,
    fixtureFromDefault({
      slots: {
        e1: { class: 'lamp', group: 'east', quantity: 2 },
        e2: { class: 'lamp', group: 'east', quantity: 1 },
      },
      reservations: [],
    }),
    new Map([['east', true]]),
  );
}

test('凭条生命周期：planned → promised → accepted → acked', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  const tx = s.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  const r = await tx.commit();
  assert.equal(r.status, 'committed');
  const display = r.vouchers[0].display;
  assert.match(display, /^a-1$/); // 约定编号：label-序号
  assert.equal(s.ledger.byDisplay(display).state, 'promised');
  s.ledger.accept(display);
  assert.equal(s.ledger.byDisplay(display).state, 'accepted');
  const ack = s.ledger.ack(display);
  assert.equal(ack.state, 'acked');
  assert.equal(ack.duplicated, false);
  // 重复确认幂等
  const again = s.ledger.ack(display);
  assert.equal(again.duplicated, true);
});

test('未提交的凭条不能被发放口接收', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  const tx = s.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  await tx.prepare();
  const display = tx.voucherPlans[0].display;
  assert.throws(() => s.ledger.accept(display), VoucherError);
});

test('重试不重复兑现：同一幂等键复用凭条编号', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  const a = s.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  const b = s.begin(compiled, 'reserve', ['b', 'e2'], 'b');
  await a.prepare(); await b.prepare();
  await a.commit();
  const rb = await b.commit();
  assert.equal(rb.status, 'aborted');
  // b 历次尝试只对应一个凭条编号，且最终作废
  const bVouchers = s.ledger.summary().filter((v) => v.id.startsWith('b-'));
  assert.equal(bVouchers.length, 1);
  assert.equal(bVouchers[0].state, 'void');
});

test('断线时确认排队，重连后补兑且不重复', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  const tx = s.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  const r = await tx.commit();
  const display = r.vouchers[0].display;
  s.ledger.accept(display);
  s.ledger.disconnectGate();
  const queued = s.ledger.ack(display);
  assert.equal(queued.queued, true);
  const drained = s.ledger.reconnectGate();
  assert.deepEqual(drained, [display]);
  assert.equal(s.ledger.byDisplay(display).state, 'acked');
  // 再 ack 一次仍是幂等重复
  assert.equal(s.ledger.ack(display).duplicated, true);
});

test('拆借原子性：失败时两柜格库存都不变，且不产生任何凭条', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  const before = [s.committedGet('slots', 'e1').quantity, s.committedGet('slots', 'e2').quantity];
  const bad = s.begin(compiled, 'transfer', ['e1', 'e2', 99], 'bad');
  const r = await bad.commit();
  assert.equal(r.status, 'aborted');
  assert.equal(s.committedGet('slots', 'e1').quantity, before[0]);
  assert.equal(s.committedGet('slots', 'e2').quantity, before[1]);
  // require 在 after_commit 之前失败，承诺根本没签出，因此无任何凭条
  assert.equal(s.ledger.summary().filter((v) => v.id.startsWith('bad')).length, 0);
});

test('拆借成功：状态变化与可见凭条一致', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  const tx = s.begin(compiled, 'transfer', ['e1', 'e2', 1], 't1');
  const r = await tx.commit();
  assert.equal(r.status, 'committed');
  assert.equal(s.committedGet('slots', 'e1').quantity, 1);
  assert.equal(s.committedGet('slots', 'e2').quantity, 2);
  const v = s.ledger.summary().find((x) => x.id === 't1-1');
  assert.equal(v.state, 'promised');
  assert.deepEqual(v.args, ['e1', 'e2', 1]);
});

test('一笔失败不影响另一柜组继续借用', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  s.tables.get('slots').set('w1', { row: { id: 'w1', class: 'lamp', group: 'west', quantity: 5 }, version: 1 });
  // 同组非法拆借失败
  const bad = s.begin(compiled, 'transfer', ['e1', 'e2', 99], 'bad');
  await bad.commit();
  // 另一柜组 west 的独立操作不受影响
  const ok = s.begin(compiled, 'transfer', ['w1', 'w1', 0], 'ok');
  // 用一个 west 内部合法拆借验证隔离：建第二个 west 柜格
  s.tables.get('slots').set('w2', { row: { id: 'w2', class: 'lamp', group: 'west', quantity: 0 }, version: 1 });
  const west = s.begin(compiled, 'transfer', ['w1', 'w2', 2], 'west');
  const rw = await west.commit();
  assert.equal(rw.status, 'committed');
  assert.equal(s.committedGet('slots', 'w1').quantity, 3);
  assert.equal(s.committedGet('slots', 'w2').quantity, 2);
});
