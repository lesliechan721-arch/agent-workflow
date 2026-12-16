import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const source = new URL('../schemas/judge-output.schema.json', import.meta.url);
const output = new URL('../dist/schemas/', import.meta.url);
await mkdir(output, { recursive: true });
await copyFile(source, new URL('judge-output.schema.json', output));
const digest = createHash('sha256').update(await readFile(source)).digest('hex');
await writeFile(new URL('digests.json', output), JSON.stringify({ 'judge-output': 'sha256:' + digest }) + '\n');
await chmod(new URL('../dist/bin.js', import.meta.url), 0o755);
