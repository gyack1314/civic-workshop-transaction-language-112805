import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectInputs } from './inspect-inputs.mjs';

const bundled = fileURLToPath(new URL('./inputs/', import.meta.url));
const cli = fileURLToPath(new URL('./inspect-inputs.mjs', import.meta.url));
const expected = ["defaults.json", "episodes.json", "plans/usage.stock"];

test('清单准确列出本项目资料及字节数', async () => {
  const result = await inspectInputs(bundled);
  assert.deepEqual(result.map(file => file.name).sort(), expected);
  for (const { name, bytes } of result) {
    assert.equal(bytes, (await readFile(join(bundled, name))).length);
  }
});

test('命令行输出为可读 JSON', async () => {
  const result = spawnSync(process.execPath, [cli], { cwd: tmpdir(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).files, await inspectInputs(bundled));
});

test('损坏资料会报文件名并使命令失败', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'bad.json'), '{"missing":');
  await assert.rejects(inspectInputs(root), /bad\.json/);
  const result = spawnSync(process.execPath, [cli, root], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /bad\.json/);
  assert.equal(result.stdout, '');
  await writeFile(join(root, 'bad.json'), Buffer.from([0xFF]));
  await assert.rejects(inspectInputs(root), /bad\.json/);
});
