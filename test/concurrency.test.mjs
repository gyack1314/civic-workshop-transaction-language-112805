import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/compiler.mjs';
import { Store, ConflictError } from '../src/runtime.mjs';
import { SCHEMA, fixtureFromDefault } from '../src/schema.mjs';

const reserveSrc = `
invariant LampLimit: sum(lamp.quantity where group = "east") <= 3
transaction reserve(name, slot) {
  require none(reservations where group = "east" and active)
  require quantity(slot) > 0
  change slot by -1
  insert reservation(name, "east")
  after_commit ticket(name, slot)
}`;

function makeStore(extra = {}) {
  const fx = {
    slots: {
      e1: { class: 'lamp', group: 'east', quantity: 1 },
      e2: { class: 'lamp', group: 'east', quantity: 1 },
    },
    reservations: [],
    ...extra,
  };
  return new Store(SCHEMA, fixtureFromDefault(fx), new Map([['east', true], ['west', false]]));
}

test('幻读：两个重叠预约只有一个能成立，后者重试后显式中止', async () => {
  const compiled = compile(reserveSrc, SCHEMA);
  const store = makeStore();
  const a = store.begin(compiled, 'reserve', ['a', 'e1'], 'a');
  const b = store.begin(compiled, 'reserve', ['b', 'e2'], 'b');
  await a.prepare();
  await b.prepare();
  // 两者在旧快照上都读到“目前无人预约”
  assert.equal(a.rangeReads[0].valueAtRead, true);
  assert.equal(b.rangeReads[0].valueAtRead, true);

  const ra = await a.commit();
  const rb = await b.commit();
  assert.equal(ra.status, 'committed');
  assert.equal(rb.status, 'aborted');
  assert.equal(rb.reason, 'explicit'); // 重试后 require 失败，而非静默覆盖
  assert.equal(store.committedRows('reservations').length, 1);
  assert.equal(store.committedGet('slots', 'e1').quantity, 0);
  assert.equal(store.committedGet('slots', 'e2').quantity, 1); // b 未写入
});

test('分组余额：写不同柜格也可能违反同一个上限', async () => {
  const src = `
invariant LampLimit: sum(lamp.quantity where group = "east") <= 3
transaction add(slot, amount) { change slot by amount }`;
  const compiled = compile(src, SCHEMA);
  const store = makeStore(); // e1=1, e2=1
  const c = store.begin(compiled, 'add', ['e1', 1], 'c');
  const d = store.begin(compiled, 'add', ['e2', 1], 'd');
  await c.prepare(); await d.prepare();
  const rc = await c.commit();
  const rd = await d.commit();
  assert.equal(rc.status, 'committed');
  assert.equal(rd.status, 'aborted');
  assert.equal(rd.reason, 'conflict');
  assert.ok(rd.conflicts.some((x) => x.kind === 'invariant'));
  // 2 + 2 = 4 > 3，d 被拒；e2 维持 1
  assert.equal(store.committedGet('slots', 'e2').quantity, 1);
});

test('库存下界：引擎兜底拒绝负库存，即使脚本没写 require', async () => {
  const src = 'transaction grab(slot, n) { change slot by (0 - n) }';
  const compiled = compile(src, SCHEMA);
  const store = makeStore();
  const tx = store.begin(compiled, 'grab', ['e1', 5], 'g');
  const r = await tx.commit();
  assert.equal(r.status, 'aborted');
  assert.ok(r.conflicts.some((x) => x.kind === 'floor'));
  assert.equal(store.committedGet('slots', 'e1').quantity, 1);
});

test('点读版本：记录被他人修改后旧决定必须重判', async () => {
  const src = `
transaction dec(slot) {
  require quantity(slot) > 0
  change slot by -1
}`;
  const compiled = compile(src, SCHEMA);
  const store = makeStore();
  const a = store.begin(compiled, 'dec', ['e1'], 'a');
  await a.prepare();
  // 他人直接改了 e1 的版本
  const entry = store.tables.get('slots').get('e1');
  entry.row = { ...entry.row, quantity: 0 };
  entry.version += 1;
  const r = await a.commit();
  // 重试读到 quantity=0，require 失败
  assert.equal(r.status, 'aborted');
  assert.equal(store.committedGet('slots', 'e1').quantity, 0);
});

test('开关变化：open 条件改变后待办被标记为需重判', async () => {
  const src = `
transaction add(slot, amount) {
  if open(slot.group) { change slot by amount }
}`;
  const compiled = compile(src, SCHEMA);
  const store = new Store(
    SCHEMA,
    fixtureFromDefault({ slots: { w1: { class: 'lamp', group: 'west', quantity: 1 } }, reservations: [] }),
    new Map([['west', true]]),
  );
  const z = store.begin(compiled, 'add', ['w1', 4], 'z');
  await z.prepare();
  assert.equal(z.inspect().committable, true);
  store.flagState.set('west', false);
  const info = z.inspect();
  assert.equal(info.committable, false);
  assert.ok(info.conflicts.some((c) => c.kind === 'flag-changed'));
});

test('未走分支不产生范围读：else 路径下谓词读为空', async () => {
  const src = `
transaction add(slot, amount) {
  if open(slot.group) {
    require none(reservations where group = "west" and active)
    change slot by amount
  }
}`;
  const compiled = compile(src, SCHEMA);
  const store = new Store(
    SCHEMA,
    fixtureFromDefault({ slots: { w1: { class: 'lamp', group: 'west', quantity: 1 } }, reservations: [] }),
    new Map([['west', false]]),
  );
  const z = store.begin(compiled, 'add', ['w1', 1], 'z');
  await z.prepare();
  assert.equal(z.rangeReads.length, 0, '未进入 then 分支，不应登记任何范围谓词读');
  assert.equal(z.flagReads.length, 1);
});
