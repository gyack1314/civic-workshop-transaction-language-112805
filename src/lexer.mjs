// 事务脚本语言（.stock）词法分析器。
// 换行与分号都可作为语句分隔；注释支持 # 与 //。

export const KEYWORDS = new Set([
  'invariant', 'transaction', 'require', 'none', 'sum', 'count', 'min', 'max',
  'where', 'and', 'or', 'not', 'if', 'else', 'change', 'by', 'insert',
  'after_commit', 'let', 'foreach', 'in', 'abort', 'true', 'false',
  'all', 'first',
]);

const MULTI = ['<=', '>=', '==', '!='];
const SINGLE = new Set(['(', ')', '{', '}', ',', ':', '.', ';', '=', '<', '>', '+', '-', '*', '/']);

export class LexError extends Error {
  constructor(message, line, col) {
    super(`${line}:${col}: ${message}`);
    this.name = 'LexError';
    this.line = line;
    this.col = col;
  }
}

export function tokenize(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const n = source.length;

  const push = (type, value, locLine = line, locCol = col) => {
    tokens.push({ type, value, line: locLine, col: locCol });
  };

  while (i < n) {
    const ch = source[i];

    // 空白
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1; col += 1;
      continue;
    }
    if (ch === '\n') {
      push('NEWLINE', '\n');
      i += 1; line += 1; col = 1;
      continue;
    }

    // 注释
    if (ch === '#') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }

    // 数字
    if (isDigit(ch)) {
      const startCol = col;
      let j = i + 1;
      while (j < n && isDigit(source[j])) j += 1;
      if (source[j] === '.' && isDigit(source[j + 1] ?? '')) {
        j += 1;
        while (j < n && isDigit(source[j])) j += 1;
      }
      push('NUMBER', Number(source.slice(i, j)), line, startCol);
      col += j - i;
      i = j;
      continue;
    }

    // 字符串
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      const startCol = col;
      let j = i + 1;
      let out = '';
      while (j < n && source[j] !== quote) {
        if (source[j] === '\n') throw new LexError('字符串未闭合', startLine, startCol);
        if (source[j] === '\\') {
          const esc = source[j + 1];
          if (esc === 'n') out += '\n';
          else if (esc === 't') out += '\t';
          else if (esc === 'r') out += '\r';
          else if (esc === '\\' || esc === '"' || esc === "'") out += esc;
          else throw new LexError(`未知转义 \\${esc ?? ''}`, line, col + (j - i));
          j += 2;
        } else {
          out += source[j];
          j += 1;
        }
      }
      if (j >= n) throw new LexError('字符串未闭合', startLine, startCol);
      j += 1; // 跳过右引号
      push('STRING', out, startLine, startCol);
      col += j - i;
      i = j;
      continue;
    }

    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      const startCol = col;
      let j = i + 1;
      while (j < n && isIdentPart(source[j])) j += 1;
      const word = source.slice(i, j);
      push(KEYWORDS.has(word) ? 'KEYWORD' : 'IDENT', word, line, startCol);
      col += j - i;
      i = j;
      continue;
    }

    // 多字符运算符
    const two = source.slice(i, i + 2);
    if (MULTI.includes(two)) {
      push('PUNCT', two);
      i += 2; col += 2;
      continue;
    }
    if (SINGLE.has(ch)) {
      push('PUNCT', ch);
      i += 1; col += 1;
      continue;
    }

    throw new LexError(`无法识别的字符 ${JSON.stringify(ch)}`, line, col);
  }

  push('EOF', null);
  return tokens;
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}
function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}
function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch);
}
