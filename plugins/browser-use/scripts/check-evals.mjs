#!/usr/bin/env node
/** Delegates to AW's actual public parser; contains no copied AW schema/validator. */
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
if (args[0] === '--help') {
  console.log('node check-evals.mjs [--module /absolute/path/to/agent-skill-eval/dist/index.js]');
  process.exit(0);
}
if (args.length && !(args.length === 2 && args[0] === '--module')) {
  console.error('Unknown arguments. Use --help.'); process.exit(2);
}
try {
  const moduleName = args.length ? pathToFileURL(resolve(args[1])).href : '@lesliechan721/agent-skill-eval';
  const { loadSuites } = await import(moduleName);
  if (typeof loadSuites !== 'function') throw new Error('Public loadSuites export missing.');
  const evalRoot = fileURLToPath(new URL('../skills/browser-use/evals/', import.meta.url));
  const files = readdirSync(evalRoot).filter(f => f.endsWith('-cases.json'));
  const suites = await loadSuites(files.map(file => resolve(evalRoot, file)));
  const cases = suites.reduce((sum, suite) => sum + suite.cases.length, 0);
  console.log(JSON.stringify({ ok: true, parser: 'loadSuites', files: files.length, cases,
    oracleAudit: 'not-performed', modelExecution: 'not-performed' }));
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: String(e.message),
    note: 'No fallback parser. Install/build the matching AW public Eval package, then rerun.' }));
  process.exitCode = 1;
}
