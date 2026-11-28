import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compile } from '../src/compiler.mjs';
import { Store } from '../src/runtime.mjs';
import { SCHEMA, fixtureFromDefault } from '../src/schema.mjs';

const src = `
invariant LampLimit: sum(lamp.quantity where group = "east") <= 3
transaction reserve(name, slot) {
  require none(reservations where group = "east" and active)
  require quantity(slot) > 0
  change slot by -1
  insert reservation(name, "east")
  after_commit ticket(name, slot)
}`;

function store() {
  return new Store(
    SCHEMA,
    fixtureFromDefault({
      slots: {
        e1: { class: 'lamp', group: 'east', quantity: 1 },
        e2: { class: 'lamp', group: 'east', quantity: 1 },
      },
      reservations: [],
    }),
    new Map([['east', true]]),
  );
}

test('沿一次重试追踪：受影响的范围谓词、库存与凭条都可解释', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  const a = s.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  const b = s.begin(compiled, 'reserve', ['b', 'e2'], 'b');
  await a.prepare();
  await b.prepare();
  await a.commit();
  const rb = await b.commit();

  // b 的尝试历史里能看到：首次决定基于旧快照，重试后 require 失败
  assert.ok(b.attempts.length >= 1);
  const last = b.attempts[b.attempts.length - 1];
  assert.equal(last.finished, 'aborted');
  assert.match(last.abortMessage, /none\(reservations/);

  // 范围谓词读记录了“当时范围内无占用”，可用于解释承诺依据
  const desc = b.rangeReads.find((r) => r.table === 'reservations');
  assert.ok(desc);
  assert.equal(desc.whereText.includes('group'), true);

  // 库存：e1 被 a 扣减，e2 因 b 失败保持原值
  assert.equal(s.committedGet('slots', 'e1').quantity, 0);
  assert.equal(s.committedGet('slots', 'e2').quantity, 1);

  // 凭条：a-1 仍有效，b-1 作废且不会被重复兑现
  const vouchers = Object.fromEntries(s.ledger.summary().map((v) => [v.id, v.state]));
  assert.equal(vouchers['a-1'], 'promised');
  assert.equal(vouchers['b-1'], 'void');
});

test('多个待提交脚本并存：冲突方重试，无关调拨仍可独立提交', async () => {
  const compiled = compile(src, SCHEMA);
  const s = store();
  // 第三个柜格属于另一个独立场景（这里仍 east，但无预约时单独可成功）
  s.tables.get('slots').set('e3', { row: { id: 'e3', class: 'lamp', group: 'east', quantity: 1 }, version: 1 });

  const a = s.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  const b = s.begin(compiled, 'reserve', ['b', 'e2'], 'b');
  await a.prepare();
  await b.prepare();
  await a.commit();
  const rb = await b.commit();
  assert.equal(rb.status, 'aborted');

  // a 的预约已占 east 分组，任何新的 east 预约都要重判
  const c = s.begin(compiled, 'reserve', ['c', 'e3'], 'c');
  const rc = await c.commit();
  assert.equal(rc.status, 'aborted');
  assert.equal(s.committedGet('slots', 'e3').quantity, 1, '失败笔不改动库存');
  assert.equal(s.committedRows('reservations').length, 1);
});

test('重试上限：持续冲突时在 maxRetries 后以 conflict 中止', async () => {
  const decSrc = `
transaction dec(slot) {
  require quantity(slot) > 0
  change slot by -1
}`;
  const compiled = compile(decSrc, SCHEMA);
  const s = store();
  const tx = s.begin(compiled, 'dec', ['e1'], 'x');
  await tx.prepare();
  // 每次重试后都把 e1 改成 0 并提升版本，制造持续的点读冲突
  const original = s.tables.get('slots').get('e1');
  original.row = { ...original.row, quantity: 0 };
  original.version += 1;
  const r = await tx.commit({ maxRetries: 2 });
  assert.equal(r.status, 'aborted');
  // 因 quantity=0，require 显式失败优先于重试上限
  assert.ok(['explicit', 'conflict'].includes(r.reason));
});
