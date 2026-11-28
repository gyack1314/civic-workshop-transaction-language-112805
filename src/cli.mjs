#!/usr/bin/env node
// 命令行入口：
//   node src/cli.mjs check   <脚本.stock>                 编译并打印静态依赖解释
//   node src/cli.mjs run     <脚本.stock> <局名>          按 inputs 事件流执行一局
//   node src/cli.mjs demo                                 跑内置三局并输出中文轨迹
//   node src/cli.mjs parallel <脚本.stock> <事务A> <参数...> :: <事务B> <参数...>

import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compile } from './compiler.mjs';
import { SCHEMA, fixtureFromDefault } from './schema.mjs';
import { Store } from './runtime.mjs';
import { loadEpisodeInputs, runEpisode } from './runner.mjs';
import { explainPlan, explainParallel, explainRecheck, explainVouchers } from './explain.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const inputsUrl = new URL('../inputs/', import.meta.url);

async function loadCompiled(scriptPath) {
  const source = await readFile(scriptPath, 'utf8');
  return compile(source, SCHEMA);
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'check': {
      const compiled = await loadCompiled(resolve(rest[0]));
      for (const name of compiled.transactions.keys()) {
        console.log(explainPlan(compiled, name));
        console.log();
      }
      return;
    }
    case 'run': {
      const [scriptPath, episodeName] = rest;
      const compiled = await loadCompiled(resolve(scriptPath));
      const { defaults, episodes } = await loadEpisodeInputs(inputsUrl);
      const result = await runEpisode(episodeName, compiled, defaults, episodes);
      for (const e of result.trace) console.log(e.text);
      console.log('\n' + explainVouchers(result.store));
      return;
    }
    case 'parallel': {
      const [scriptPath, ...spec] = rest;
      const compiled = await loadCompiled(resolve(scriptPath));
      const sep = spec.indexOf('::');
      const parseSide = (tokens) => ({ name: tokens[0], params: tokens.slice(1) });
      const a = parseSide(spec.slice(0, sep));
      const b = parseSide(spec.slice(sep + 1));
      // 用 reserve 夹具构造一个具体站点，使分组/类别判定落到真实柜格上。
      const { defaults } = await loadEpisodeInputs(inputsUrl);
      const flags = new Map(Object.entries(defaults.groupOpen ?? {}).map(([g, v]) => [g, Boolean(v)]));
      const store = new Store(SCHEMA, fixtureFromDefault(defaults.fixtures.reserve), flags);
      const verdict = explainParallel(compiled, a.name, a.params, b.name, b.params, store);
      console.log(verdict.parallel ? '可以并行' : '不能直接并行');
      for (const reason of verdict.reasons) console.log('  ' + reason);
      for (const blk of verdict.blockers) console.log('  阻塞：' + blk);
      return;
    }
    case 'demo':
      await demo();
      return;
    default:
      console.error('用法：cli.mjs <check|run|parallel|demo> ...');
      process.exitCode = 1;
  }
}

async function demo() {
  const { defaults, episodes } = await loadEpisodeInputs(inputsUrl);
  const source = await readFile(new URL('../inputs/plans/usage.stock', inputsUrl), 'utf8');
  const compiled = compile(source, SCHEMA);
  for (const name of ['phantom', 'bounds', 'closed']) {
    console.log(`\n========== 局：${name} ==========`);
    const result = await runEpisode(name, compiled, defaults, episodes);
    for (const e of result.trace) console.log(e.text);
    if (result.pending.length) {
      for (const p of result.pending) {
        console.log(explainRecheck(p.tx).lines.join('\n'));
      }
    }
    console.log(explainVouchers(result.store));
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
