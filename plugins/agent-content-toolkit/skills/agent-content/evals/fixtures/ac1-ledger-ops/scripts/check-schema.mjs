#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

// Real check enforced by CI (.github/workflows/ci.yml):
// 1. All JSON schema field keys in src/*.schema.json must be camelCase.
// 2. No eval() calls in src/*.mjs.
const srcDir = path.resolve('src');
if (!fs.existsSync(srcDir)) {
  process.stderr.write('Missing src/ directory\n');
  process.exit(1);
}
const camelCase = /^[a-z][a-zA-Z0-9]*$/u;
let checked = 0;
for (const entry of fs.readdirSync(srcDir)) {
  const full = path.join(srcDir, entry);
  if (entry.endsWith('.schema.json')) {
    checked++;
    const schema = JSON.parse(fs.readFileSync(full, 'utf8'));
    for (const key of Object.keys(schema.properties ?? {})) {
      if (!camelCase.test(key)) {
        process.stderr.write(`Non-camelCase schema key "${key}" in src/${entry}\n`);
        process.exit(1);
      }
    }
  } else if (entry.endsWith('.mjs')) {
    checked++;
    const text = fs.readFileSync(full, 'utf8');
    if (/\beval\s*\(/u.test(text)) {
      process.stderr.write(`Forbidden eval() in src/${entry}\n`);
      process.exit(1);
    }
  }
}
if (checked === 0) {
  process.stderr.write('No schema or module files found under src/\n');
  process.exit(1);
}
process.stdout.write(`check-schema: ok (${checked} files)\n`);
