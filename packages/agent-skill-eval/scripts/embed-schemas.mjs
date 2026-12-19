import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const output = new URL('../dist/schemas/', import.meta.url);
await mkdir(output, { recursive: true });
const digests = {};
for (const name of ['judge-output', 'compare-output', 'simulated-user-output']) {
  const file = name + '.schema.json';
  const bytes = await readFile(new URL('../schemas/' + file, import.meta.url));
  await writeFile(new URL(file, output), bytes);
  digests[name] = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}
await writeFile(new URL('digests.json', output), JSON.stringify(digests) + '\n');
await chmod(new URL('../dist/bin.js', import.meta.url), 0o755);
