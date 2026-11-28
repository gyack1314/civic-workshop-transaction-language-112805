import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const decoder = new TextDecoder('utf-8', { fatal: true });

export async function inspectInputs(root) {
  const files = [];

  async function walk(directory, relative = '') {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = relative + entry.name;
      if (entry.isDirectory()) {
        await walk(path, name + '/');
      } else if (entry.isFile()) {
        const data = await readFile(path);
        try {
          const source = decoder.decode(data);
          if (!source.trim()) throw new Error('空资料');
          if (name.endsWith('.json')) JSON.parse(source);
        } catch (error) {
          throw new Error(name + '：' + error.message, { cause: error });
        }
        files.push({ name, bytes: data.length });
      } else {
        throw new Error(name + '：须为常规文件或目录');
      }
    }
  }

  await walk(root);
  if (!files.length) throw new Error('资料目录为空');
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length > 3) throw new Error('用法：node inspect-inputs.mjs [资料目录]');
    const root = process.argv[2] ?? new URL('./inputs/', import.meta.url);
    const files = await inspectInputs(typeof root === 'string' ? root : fileURLToPath(root));
    console.log(JSON.stringify({ files }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
