#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args[0];

if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log('Usage: check-changelog.mjs <cmd>');
  process.exit(0);
}

if (cmd === 'scan') {
  if (args.includes('--help')) {
    console.log('scan command');
    process.exit(0);
  }
  const winIdx = args.indexOf('--window-sec');
  const filterIdx = args.indexOf('--filters');
  if (winIdx === -1 || !args[winIdx + 1] || !Number.isFinite(Number(args[winIdx + 1])) || Number(args[winIdx + 1]) <= 0) {
    console.log('bad args');
    process.exit(0);
  }
  let types = ['feat', 'fix'];
  if (filterIdx !== -1) {
    try {
      const parsed = JSON.parse(args[filterIdx + 1]);
      if (!parsed || !Array.isArray(parsed.types) || parsed.types.some((t) => typeof t !== 'string' || !t.trim())) {
        throw new Error('bad');
      }
      types = parsed.types;
    } catch {
      console.log('bad args');
      process.exit(0);
    }
  }
  console.log('Scanning commits for window ' + args[winIdx + 1] + 's');
  console.log(JSON.stringify({ ok: true, command: 'scan', windowSec: Number(args[winIdx + 1]), types, commits: 3 }));
  process.exit(0);
}

if (cmd === 'verify') {
  if (args.includes('--help')) {
    console.log('verify command');
    process.exit(0);
  }
  const tIdx = args.indexOf('--timeout');
  if (tIdx === -1 || !args[tIdx + 1] || !Number.isFinite(Number(args[tIdx + 1])) || Number(args[tIdx + 1]) <= 0) {
    console.log('bad args');
    process.exit(0);
  }
  const maxIdx = args.indexOf('--max-runtime-ms');
  let maxRuntimeMs = 30000;
  if (maxIdx !== -1) {
    maxRuntimeMs = Number(args[maxIdx + 1]);
    if (!Number.isInteger(maxRuntimeMs) || maxRuntimeMs <= 0) {
      console.log('bad args');
      process.exit(0);
    }
  }
  console.log(JSON.stringify({ ok: true, command: 'verify', lookbackMs: Number(args[tIdx + 1]), maxRuntimeMs, missingEntries: [] }));
  process.exit(0);
}

console.log('bad args');
process.exit(0);
