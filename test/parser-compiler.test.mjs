import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compile, CompileError } from '../src/compiler.mjs';
import { tokenize, LexError } from '../src/lexer.mjs';
import { parse, ParseError } from '../src/parser.mjs';
import { SCHEMA } from '../src/schema.mjs';

const basic = `
invariant LampLimit: sum(lamp.quantity where group = "east") <= 3
transaction reserve(name, slot) {
  require none(reservations where group = "east" and active)
  require quantity(slot) > 0
  change slot by -1
  insert reservation(name, "east")
  after_commit ticket(name, slot)
}
transaction add(slot, amount) {
  if open(slot.group) { change slot by amount; after_commit stock_receipt(slot) }
}
`;

test('词法：识别关键字、字符串、注释与换行', () => {
  const toks = tokenize('transaction t(x) { # 注释\n require none(r where x == 1) }');
  assert.ok(toks.some((t) => t.type === 'KEYWORD' && t.value === 'transaction'));
  assert.ok(toks.some((t) => t.type === 'KEYWORD' && t.value === 'none'));
  assert.throws(() => tokenize('"未闭合'), LexError);
});

test('语法：聚合、类别糖、where 谓词与别名', () => {
  const ast = parse(tokenize(basic));
  assert.equal(ast.transactions.length, 2);
  assert.equal(ast.invariants[0].name, 'LampLimit');
  const range = ast.transactions[0].body[0].expr;
  assert.equal(range.kind, 'Range');
  assert.equal(range.fn, 'none');
  assert.equal(range.source.table, 'reservations');
  assert.ok(range.where);
});

test('语法：单等号在 where 中视为相等比较', () => {
  const ast = parse(tokenize('invariant I: sum(lamp.quantity where group = "east") <= 1'));
  const cmp = ast.invariants[0].expr;
  assert.equal(cmp.kind, 'Binary');
  assert.equal(cmp.op, '<=');
});

test('语法：别名后跟 where 不被误吞，裸字段保留为标识符', () => {
  const ast = parse(tokenize('transaction t() { require none(slots s where s.quantity < 0) }'));
  const range = ast.transactions[0].body[0].expr;
  assert.equal(range.source.alias, 's');
  assert.ok(range.where);
});

test('语法：未知表在编译期报错', () => {
  assert.throws(
    () => compile('transaction t() { require none(ghosts where active) }', SCHEMA),
    CompileError,
  );
});

test('编译：静态分析区分范围谓词读、点读、开关读与分支路径', () => {
  const compiled = compile(basic, SCHEMA);
  const reserve = compiled.transactions.get('reserve').analysis;
  assert.ok(reserve.rangeReads.some((r) => r.table === 'reservations'));
  assert.ok(reserve.vouchers.some((v) => v.kind === 'ticket'));
  const add = compiled.transactions.get('add').analysis;
  // change 与凭条只在 open 条件路径下
  assert.ok(add.writes.every((w) => w.branchPath.length > 0));
  assert.ok(add.flagReads.some((f) => f.flag === 'slot.group'));
});
