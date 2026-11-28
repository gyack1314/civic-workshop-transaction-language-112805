// .stock 事务脚本语言的递归下降语法分析器。
// 输出带源码位置的 AST，供编译器静态分析与解释器执行。

export class ParseError extends Error {
  constructor(message, token) {
    super(`${token?.line ?? '?'}:${token?.col ?? '?'}: ${message}`);
    this.name = 'ParseError';
  }
}

const AGG_FNS = new Set(['none', 'sum', 'count', 'min', 'max', 'all', 'first']);

export function parse(tokens) {
  let p = 0;

  const peek = (offset = 0) => tokens[p + offset];
  const at = (value) => {
    const t = peek();
    return t.type === 'KEYWORD' ? t.value === value : t.value === value;
  };
  const atPunct = (value) => peek().type === 'PUNCT' && peek().value === value;
  const atKw = (value) => peek().type === 'KEYWORD' && peek().value === value;

  function eat(value) {
    const t = peek();
    if (t.type === 'EOF') throw new ParseError(`期望 ${value}，但脚本已结束`, t);
    if (t.type === 'KEYWORD' || t.type === 'PUNCT') {
      if (t.value !== value) throw new ParseError(`期望 ${value}，实际是 ${t.value}`, t);
    } else if (t.value !== value) {
      throw new ParseError(`期望 ${value}，实际是 ${JSON.stringify(t.value)}`, t);
    }
    p += 1;
    return t;
  }
  function eatPunct(value) {
    const t = peek();
    if (!atPunct(value)) throw new ParseError(`期望 ${value}，实际是 ${t.value ?? t.type}`, t);
    p += 1;
    return t;
  }
  function eatKw(value) {
    const t = peek();
    if (!atKw(value)) throw new ParseError(`期望关键字 ${value}，实际是 ${t.value ?? t.type}`, t);
    p += 1;
    return t;
  }
  function maybeKw(value) {
    if (atKw(value)) { p += 1; return true; }
    return false;
  }
  function maybePunct(value) {
    if (atPunct(value)) { p += 1; return true; }
    return false;
  }
  function skipSeparators() {
    while (peek().type === 'NEWLINE' || atPunct(';')) p += 1;
  }
  function expectSeparator() {
    if (atPunct(';') || peek().type === 'NEWLINE' || atPunct('}')) return;
    throw new ParseError(`语句之间需要换行或分号，实际是 ${peek().value ?? peek().type}`, peek());
  }

  // ---- 顶层 ----
  function parseProgram() {
    const node = { kind: 'Program', invariants: [], transactions: [] };
    skipSeparators();
    while (peek().type !== 'EOF') {
      if (atKw('invariant')) node.invariants.push(parseInvariant());
      else if (atKw('transaction')) node.transactions.push(parseTransaction());
      else throw new ParseError(`顶层只允许 invariant 或 transaction，实际是 ${peek().value}`, peek());
      skipSeparators();
    }
    return node;
  }

  function parseInvariant() {
    const start = eatKw('invariant');
    const name = eatIdent('不变量名称');
    eatPunct(':');
    const expr = parseExpression();
    return { kind: 'Invariant', name: name.value, expr, line: start.line };
  }

  function parseTransaction() {
    const start = eatKw('transaction');
    const nameTok = eatIdent('事务名称');
    eatPunct('(');
    const params = [];
    if (!atPunct(')')) {
      do {
        params.push(eatIdent('参数名').value);
      } while (maybePunct(','));
    }
    eatPunct(')');
    skipSeparators();
    eatPunct('{');
    skipSeparators();
    const body = [];
    while (!atPunct('}')) {
      if (peek().type === 'EOF') throw new ParseError('事务体缺少 }', peek());
      body.push(parseStatement());
      skipSeparators();
    }
    eatPunct('}');
    return { kind: 'Transaction', name: nameTok.value, params, body, line: start.line };
  }

  // ---- 语句 ----
  function parseStatement() {
    const t = peek();
    if (t.type === 'KEYWORD') {
      switch (t.value) {
        case 'require': return parseRequire();
        case 'let': return parseLet();
        case 'if': return parseIf();
        case 'change': return parseChange();
        case 'insert': return parseInsert();
        case 'after_commit': return parseVoucher();
        case 'foreach': return parseForeach();
        case 'abort': return parseAbort();
        default:
          throw new ParseError(`不能以关键字 ${t.value} 开始一条语句`, t);
      }
    }
    // 赋值或表达式语句
    const expr = parseExpression();
    if (atPunct('=')) {
      p += 1;
      const value = parseExpression();
      return { kind: 'Assign', target: expr, value, line: t.line };
    }
    return { kind: 'ExprStmt', expr, line: t.line };
  }

  function parseRequire() {
    const start = eatKw('require');
    const expr = parseExpression();
    return { kind: 'Require', expr, line: start.line };
  }

  function parseLet() {
    const start = eatKw('let');
    const name = eatIdent('变量名').value;
    eatPunct('=');
    const value = parseExpression();
    return { kind: 'Let', name, value, line: start.line };
  }

  function parseIf() {
    const start = eatKw('if');
    const cond = parseExpression();
    skipSeparators();
    eatPunct('{');
    skipSeparators();
    const thenBody = [];
    while (!atPunct('}')) {
      thenBody.push(parseStatement());
      skipSeparators();
    }
    eatPunct('}');
    let elseBody = null;
    skipSeparators();
    if (maybeKw('else')) {
      skipSeparators();
      if (atKw('if')) {
        elseBody = [parseIf()];
      } else {
        eatPunct('{');
        skipSeparators();
        elseBody = [];
        while (!atPunct('}')) {
          elseBody.push(parseStatement());
          skipSeparators();
        }
        eatPunct('}');
      }
    }
    return { kind: 'If', cond, then: thenBody, else: elseBody, line: start.line };
  }

  function parseChange() {
    const start = eatKw('change');
    const target = parseExpression();
    eatKw('by');
    const delta = parseExpression();
    return { kind: 'Change', target, delta, line: start.line };
  }

  function parseInsert() {
    const start = eatKw('insert');
    const table = eatIdent('表名');
    eatPunct('(');
    const args = [];
    if (!atPunct(')')) {
      do {
        args.push(parseExpression());
      } while (maybePunct(','));
    }
    eatPunct(')');
    return { kind: 'Insert', table: table.value, args, line: start.line };
  }

  function parseVoucher() {
    const start = eatKw('after_commit');
    const kind = eatIdent('凭条类型');
    eatPunct('(');
    const args = [];
    if (!atPunct(')')) {
      do {
        args.push(parseExpression());
      } while (maybePunct(','));
    }
    eatPunct(')');
    return { kind: 'Voucher', voucher: kind.value, args, line: start.line };
  }

  function parseForeach() {
    const start = eatKw('foreach');
    const name = eatIdent('循环变量名').value;
    eatKw('in');
    const collection = parseExpression();
    skipSeparators();
    eatPunct('{');
    skipSeparators();
    const body = [];
    while (!atPunct('}')) {
      body.push(parseStatement());
      skipSeparators();
    }
    eatPunct('}');
    return { kind: 'Foreach', name, collection, body, line: start.line };
  }

  function parseAbort() {
    const start = eatKw('abort');
    let message = null;
    if (peek().type === 'STRING') {
      message = peek().value;
      p += 1;
    }
    return { kind: 'Abort', message, line: start.line };
  }

  // ---- 表达式（优先级从低到高） ----
  function parseExpression() {
    return parseOr();
  }
  function parseOr() {
    let left = parseAnd();
    while (atKw('or')) {
      const op = eatKw('or');
      const right = parseAnd();
      left = { kind: 'Binary', op: 'or', left, right, line: op.line };
    }
    return left;
  }
  function parseAnd() {
    let left = parseNot();
    while (atKw('and')) {
      const op = eatKw('and');
      const right = parseNot();
      left = { kind: 'Binary', op: 'and', left, right, line: op.line };
    }
    return left;
  }
  function parseNot() {
    if (atKw('not')) {
      const op = eatKw('not');
      return { kind: 'Unary', op: 'not', arg: parseNot(), line: op.line };
    }
    return parseComparison();
  }
  function parseComparison() {
    const left = parseAdditive();
    const t = peek();
    // where 谓词里允许单 = 表示相等（脚本风格），语句赋值的 = 在 parseStatement 单独处理
    if (t.type === 'PUNCT' && ['<=', '>=', '<', '>', '==', '!=', '='].includes(t.value)) {
      p += 1;
      const right = parseAdditive();
      const op = t.value === '=' ? '==' : t.value;
      return { kind: 'Binary', op, left, right, line: t.line };
    }
    return left;
  }
  function parseAdditive() {
    let left = parseMultiplicative();
    while (true) {
      const t = peek();
      if (t.type === 'PUNCT' && (t.value === '+' || t.value === '-')) {
        p += 1;
        const right = parseMultiplicative();
        left = { kind: 'Binary', op: t.value, left, right, line: t.line };
      } else break;
    }
    return left;
  }
  function parseMultiplicative() {
    let left = parseUnary();
    while (true) {
      const t = peek();
      if (t.type === 'PUNCT' && (t.value === '*' || t.value === '/')) {
        p += 1;
        const right = parseUnary();
        left = { kind: 'Binary', op: t.value, left, right, line: t.line };
      } else break;
    }
    return left;
  }
  function parseUnary() {
    const t = peek();
    if (t.type === 'PUNCT' && t.value === '-') {
      p += 1;
      return { kind: 'Unary', op: '-', arg: parseUnary(), line: t.line };
    }
    if (t.type === 'PUNCT' && t.value === '+') {
      p += 1;
      return parseUnary();
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let expr = parsePrimary();
    while (true) {
      if (atPunct('.')) {
        const dot = eatPunct('.');
        const name = eatIdent('字段或方法名');
        // 聚合糖：lamp.quantity 中 lamp 不是已知表时，由编译器按类别糖处理；
        // 解析阶段一律生成 Member，由后续阶段判定。
        expr = { kind: 'Member', object: expr, field: name.value, line: dot.line };
      } else if (atPunct('(')) {
        const callLine = peek().line;
        const callee = expr;
        eatPunct('(');
        const args = [];
        if (!atPunct(')')) {
          do {
            args.push(parseExpression());
          } while (maybePunct(','));
        }
        eatPunct(')');
        expr = { kind: 'Call', callee, args, line: callLine };
      } else break;
    }
    return expr;
  }

  // 范围查询：<表> where <行别名> <谓词>
  // 聚合查询：none/sum/...(<表或类别糖> [where <谓词>])
  function parsePrimary() {
    const t = peek();

    if (t.type === 'NUMBER') { p += 1; return { kind: 'Literal', value: t.value, line: t.line }; }
    if (t.type === 'STRING') { p += 1; return { kind: 'Literal', value: t.value, line: t.line }; }
    if (t.type === 'KEYWORD' && (t.value === 'true' || t.value === 'false')) {
      p += 1;
      return { kind: 'Literal', value: t.value === 'true', line: t.line };
    }
    if (atPunct('(')) {
      eatPunct('(');
      const expr = parseExpression();
      eatPunct(')');
      return expr;
    }

    // 聚合 / 集合函数（聚合名在词法层是 KEYWORD）：
    //   none(reservations where ...)   —— 括号包裹
    //   sum(lamp.quantity where ...)   —— 同上
    //   sum lamp.quantity where ...    —— 不带括号（不变量常用）
    if (t.type === 'KEYWORD' && AGG_FNS.has(t.value)) {
      // 括号形式：sum(...) / none(...)，且括号内是范围源（标识符开头）
      if (tokens[p + 1]?.type === 'PUNCT' && tokens[p + 1].value === '(' && tokens[p + 2]?.type === 'IDENT') {
        p += 1; // 消费聚合名
        eatPunct('(');
        const source = parseRangeSource();
        let where = null;
        if (maybeKw('where')) where = parseExpression();
        eatPunct(')');
        return { kind: 'Range', fn: t.value, source, where, line: t.line };
      }
      // 裸聚合：后面必须紧跟范围源（表名或类别糖）
      if (peek().type === 'IDENT') {
        p += 1; // 消费聚合名
        const source = parseRangeSource();
        let where = null;
        if (maybeKw('where')) where = parseExpression();
        return { kind: 'Range', fn: t.value, source, where, line: t.line };
      }
      throw new ParseError(`聚合 ${t.value} 后需要表名或器材类别`, t);
    }

    if (t.type !== 'IDENT') {
      throw new ParseError(`无法解析的表达式开头：${t.value ?? t.type}`, t);
    }
    p += 1;
    const ident = { kind: 'Ident', name: t.value, line: t.line };

    // 普通函数调用（如 get(slots, id)、open(group)）
    if (atPunct('(')) {
      eatPunct('(');
      const args = [];
      if (!atPunct(')')) {
        do {
          args.push(parseExpression());
        } while (maybePunct(','));
      }
      eatPunct(')');
      return { kind: 'Call', callee: ident, args, line: t.line };
    }
    return ident;
  }

  // 解析范围来源：表名（可带别名），或类别糖 lamp.quantity（可带别名）
  function parseRangeSource() {
    const first = eatIdent('表名或器材类别');
    let source = { kind: 'TableRef', table: first.value, alias: null, line: first.line };
    if (atPunct('.')) {
      eatPunct('.');
      const field = eatIdent('聚合字段');
      source = {
        kind: 'ClassSugar',
        className: first.value,
        field: field.value,
        alias: null,
        line: first.line,
      };
    }
    // 可选别名：slots s / reservations r。
    // 当前 token 是别名标识符，且它后面跟 where 或右括号时才作为别名消费；
    // where 谓词里的裸字段（group、active）后面跟运算符，不会被误判。
    if (peek().type === 'IDENT') {
      const afterAlias = tokens[p + 1];
      const endsAlias =
        !afterAlias ||
        (afterAlias.type === 'KEYWORD' && afterAlias.value === 'where') ||
        (afterAlias.type === 'PUNCT' && afterAlias.value === ')');
      if (endsAlias) {
        const aliasTok = peek();
        p += 1;
        source.alias = aliasTok.value;
      }
    }
    return source;
  }

  function eatIdent(what) {
    const t = peek();
    if (t.type !== 'IDENT') throw new ParseError(`期望${what}，实际是 ${t.value ?? t.type}`, t);
    p += 1;
    return t;
  }

  const ast = parseProgram();
  if (p !== tokens.length - 1) {
    throw new ParseError('脚本结束后仍有多余符号', tokens[p]);
  }
  return ast;
}

export function parseSource(source) {
  // 延迟引入，避免测试单独使用时的循环依赖负担
  return parse(tokenize(source));
}
