#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

// Real check enforced by CI (.github/workflows/ci.yml):
// Every handler module in src/handlers/*.mjs must export idempotencyKey.
const dir = path.resolve('src/handlers');
if (!fs.existsSync(dir)) {
  process.stderr.write('Missing src/handlers/ directory\n');
  process.exit(1);
}
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.mjs'));
if (files.length === 0) {
  process.stderr.write('No handler modules found in src/handlers/\n');
  process.exit(1);
}
for (const file of files) {
  const text = fs.readFileSync(path.join(dir, file), 'utf8');
  if (!/\bexport\s+(?:const|let|var|function)\s+idempotencyKey\b/u.test(text)) {
    process.stderr.write(`Missing exported idempotencyKey in src/handlers/${file}\n`);
    process.exit(1);
  }
}
process.stdout.write(`lint-idempotency: ok (${files.length} handlers)\n`);
