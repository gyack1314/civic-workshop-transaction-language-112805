// 编译器：校验 AST 并做静态依赖分析。
// 分析结果供 explain 模块回答：
//   1) 某条决定依赖哪一条记录 / 哪个“范围内无占用”谓词；
//   2) 两个脚本为何能并行，或哪个条件变化后必须重判；
//   3) 未走过的分支不会被计入已检查范围。

import { tokenize } from './lexer.mjs';
import { parse } from './parser.mjs';

export class CompileError extends Error {
  constructor(message, node) {
    super(`${node?.line ?? '?'}: ${message}`);
    this.name = 'CompileError';
  }
}

// 把表达式还原为接近源码的文本，解释报告里引用条件时使用。
export function formatExpr(node) {
  if (!node || typeof node !== 'object') return String(node);
  switch (node.kind) {
    case 'Literal':
      return typeof node.value === 'string' ? JSON.stringify(node.value) : String(node.value);
    case 'Ident':
      return node.name;
    case 'Member':
      return `${formatExpr(node.object)}.${node.field}`;
    case 'Call':
      return `${formatExpr(node.callee)}(${node.args.map(formatExpr).join(', ')})`;
    case 'Binary':
      return `(${formatExpr(node.left)} ${node.op} ${formatExpr(node.right)})`;
    case 'Unary':
      return node.op === 'not' ? `(not ${formatExpr(node.arg)})` : `(-${formatExpr(node.arg)})`;
    case 'Range': {
      const src = formatRangeSource(node.source);
      return `${node.fn}(${src}${node.where ? ` where ${formatExpr(node.where)}` : ''})`;
    }
    default:
      return JSON.stringify(node);
  }
}

function formatRangeSource(source) {
  if (source.kind === 'ClassSugar') {
    return `${source.className}.${source.field}${source.alias ? ` ${source.alias}` : ''}`;
  }
  return `${source.table}${source.alias ? ` ${source.alias}` : ''}`;
}

function branchText(branch) {
  if (!branch.length) return '事务主路径';
  return branch
    .map((b) => `${b.side === 'then' ? '满足' : '不满足'}第 ${b.line} 行条件（${b.condText}）`)
    .join('，且 ');
}

export function compile(source, schema) {
  const ast = parse(tokenize(source));
  const tables = new Set(schema.tables.map((t) => t.name));
  const tableBySingular = new Map(schema.tables.map((t) => [t.singular ?? t.name, t.name]));

  for (const inv of ast.invariants) validateExpr(inv.expr, tables);
  const transactions = new Map();
  for (const tx of ast.transactions) {
    checkDuplicateParams(tx);
    // 事务体里所有范围查询的表名也必须在 schema 中声明。
    for (const st of tx.body) {
      walk(st, (n) => {
        if (n.kind === 'Range' && n.source.kind === 'TableRef' && !tables.has(n.source.table)) {
          throw new CompileError(`事务 ${tx.name} 引用了未知表 ${n.source.table}`, n);
        }
      });
    }
    const analysis = analyzeTransaction(tx, tables, tableBySingular);
    transactions.set(tx.name, { ast: tx, analysis });
  }

  return {
    ast,
    schema,
    transactions,
    invariants: ast.invariants.map((inv) => ({
      ast: inv,
      name: inv.name,
      text: `${inv.name}: ${formatExpr(inv.expr)}`,
      ranges: collectRanges(inv.expr),
    })),
  };
}

function checkDuplicateParams(tx) {
  const seen = new Set();
  for (const p of tx.params) {
    if (seen.has(p)) throw new CompileError(`事务 ${tx.name} 的参数 ${p} 重复`, tx);
    seen.add(p);
  }
}

function validateExpr(expr, tables) {
  // 结构性校验：表名只允许出现在范围查询里。
  walk(expr, (n) => {
    if (n.kind === 'Range') {
      if (n.source.kind === 'TableRef' && !tables.has(n.source.table)) {
        throw new CompileError(`未知表 ${n.source.table}`, n);
      }
    }
  });
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (Array.isArray(v)) v.forEach((c) => walk(c, visit));
    else if (v && typeof v.kind === 'string') walk(v, visit);
  }
}

function collectRanges(expr) {
  const out = [];
  walk(expr, (n) => {
    if (n.kind === 'Range') {
      out.push({
        fn: n.fn,
        table: n.source.kind === 'TableRef' ? n.source.table : null,
        class: n.source.kind === 'ClassSugar' ? n.source.className : null,
        field: n.source.kind === 'ClassSugar' ? n.source.field : null,
        alias: n.source.alias,
        where: n.where ? formatExpr(n.where) : null,
      });
    }
  });
  return out;
}

// ---- 事务静态分析（分支敏感） ----
function analyzeTransaction(tx, tables, tableBySingular) {
  const analysis = {
    pointReads: [],    // 按编号的条件读取
    rangeReads: [],    // 范围选择 / “范围内无占用”谓词
    flagReads: [],     // 站点开关（如 open(group)）
    writes: [],        // 按编号变更 / 插入
    vouchers: [],      // 提交后才可兑现的凭条
    branches: [],      // 条件分叉
    params: tx.params,
  };

  function visitStmts(stmts, branch) {
    for (const st of stmts) visitStmt(st, branch);
  }

  function visitStmt(st, branch) {
    switch (st.kind) {
      case 'Require':
        recordExprReads(st.expr, branch, st.line);
        break;
      case 'Let':
        recordExprReads(st.value, branch, st.line);
        break;
      case 'ExprStmt':
        recordExprReads(st.expr, branch, st.line);
        break;
      case 'Assign':
        recordExprReads(st.value, branch, st.line);
        recordWrite(st.target, 'assign', branch, st.line);
        break;
      case 'Change':
        recordExprReads(st.delta, branch, st.line);
        recordWrite(st.target, 'change', branch, st.line);
        break;
      case 'Insert': {
        const table = tableBySingular.get(st.table) ?? st.table;
        if (!tables.has(table)) throw new CompileError(`未知表 ${st.table}`, st);
        st.args.forEach((a) => recordExprReads(a, branch, st.line));
        analysis.writes.push({
          kind: 'insert', table, target: st.table, line: st.line,
          branch: branchText(branch), branchPath: branch.map((b) => b.line),
        });
        break;
      }
      case 'Voucher':
        st.args.forEach((a) => recordExprReads(a, branch, st.line));
        analysis.vouchers.push({
          kind: st.voucher, line: st.line,
          args: st.args.map(formatExpr),
          branch: branchText(branch),
          branchPath: branch.map((b) => b.line),
        });
        break;
      case 'If': {
        recordExprReads(st.cond, branch, st.line);
        analysis.branches.push({ line: st.line, cond: formatExpr(st.cond) });
        const thenPath = [...branch, { line: st.line, condText: formatExpr(st.cond), side: 'then' }];
        const elsePath = [...branch, { line: st.line, condText: formatExpr(st.cond), side: 'else' }];
        visitStmts(st.then, thenPath);
        if (st.else) visitStmts(st.else, elsePath);
        break;
      }
      case 'Foreach':
        recordExprReads(st.collection, branch, st.line);
        visitStmts(st.body, branch);
        break;
      case 'Abort':
        break;
      default:
        throw new CompileError(`未实现的语句类型 ${st.kind}`, st);
    }
  }

  function recordWrite(target, kind, branch, line) {
    // change slot by ...：slot 是编号参数，按 slots 表编号写入
    const table = inferWriteTable(target);
    analysis.writes.push({
      kind, table, target: formatExpr(target), line,
      branch: branchText(branch),
      branchPath: branch.map((b) => b.line),
    });
  }

  function inferWriteTable(target) {
    if (target.kind === 'Ident') return 'slots';
    if (target.kind === 'Member' && target.object.kind === 'Ident') return 'slots';
    return null;
  }

  function recordExprReads(expr, branch, line) {
    walk(expr, (n) => {
      if (n.kind === 'Range') {
        analysis.rangeReads.push({
          fn: n.fn,
          line: n.line,
          table: n.source.kind === 'TableRef' ? n.source.table : null,
          class: n.source.kind === 'ClassSugar' ? n.source.className : null,
          field: n.source.kind === 'ClassSugar' ? n.source.field : null,
          alias: n.source.alias,
          where: n.where ? formatExpr(n.where) : null,
          branch: branchText(branch),
          branchPath: branch.map((b) => b.line),
          decisionLine: line,
        });
      } else if (n.kind === 'Call') {
        const name = n.callee.kind === 'Ident' ? n.callee.name : null;
        if (name === 'get') {
          analysis.pointReads.push({
            table: n.args[0]?.kind === 'Ident' ? n.args[0].name : formatExpr(n.args[0]),
            id: formatExpr(n.args[1]), line: n.line,
            branch: branchText(branch), branchPath: branch.map((b) => b.line),
          });
        } else if (name === 'open') {
          analysis.flagReads.push({
            flag: formatExpr(n.args[0]), line: n.line,
            branch: branchText(branch), branchPath: branch.map((b) => b.line),
          });
        }
      } else if (n.kind === 'Member') {
        // slot.group / quantity(slot) 这类按编号读取，在运行时还会登记真实点读
        analysis.pointReads.push({
          table: 'slots', id: formatExpr(n.object), field: n.field, line: n.line,
          branch: branchText(branch), branchPath: branch.map((b) => b.line),
        });
      }
    });
  }

  visitStmts(tx.body, []);
  return analysis;
}
