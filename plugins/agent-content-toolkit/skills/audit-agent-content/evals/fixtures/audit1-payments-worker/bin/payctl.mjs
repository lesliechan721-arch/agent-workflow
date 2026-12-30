#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const sub = args[0];

const HELP = {
  status: `Usage: node bin/payctl.mjs status [options]

Options:
  --pretty             Pretty-print JSON output
  --no-ansi            Disable terminal colors
  --width <n>          Column width (default: 100)
  --tz <iana>          Display timezone (default: UTC)
  --page <n>           Page index (default: 1)
  --quiet              Suppress progress lines
`,
  reconcile: `Usage: node bin/payctl.mjs reconcile [options]

Options:
  --lookback-hours <n> Audit window in hours (default: 24)
  --pretty             Pretty-print JSON output
`,
  replay: `Usage: node bin/payctl.mjs replay [options]

Options:
  --batch <file>          Transaction batch JSON file
  --lookback-minutes <n>  Lookback window in minutes (default: 60)
  --dry-run               Preview settlement replay without charging
  --purge-settled         Remove settled archive entries
`,
};

function readPositiveInt(flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx === -1) return fallback;
  const val = Number(args[idx + 1]);
  if (!Number.isInteger(val) || val <= 0) {
    process.stderr.write(`Invalid positive integer for ${flag}\n`);
    process.exit(2);
  }
  return val;
}

if (!sub || sub === '--help' || sub === '-h') {
  process.stdout.write('Usage: node bin/payctl.mjs <status|reconcile|replay> [options]\n');
  process.exit(0);
}
if (!Object.hasOwn(HELP, sub)) {
  process.stderr.write(`Unknown subcommand: ${sub}\n`);
  process.exit(2);
}
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(HELP[sub]);
  process.exit(0);
}
if (sub === 'reconcile') {
  if (args.includes('--lookback-minutes')) {
    process.stderr.write('Unsupported option --lookback-minutes for reconcile (use --lookback-hours)\n');
    process.exit(2);
  }
  const lookbackHours = readPositiveInt('--lookback-hours', 24);
  process.stdout.write(JSON.stringify({ ok: true, simulated: true, sub, lookbackHours }) + '\n');
  process.exit(0);
}
if (sub === 'replay') {
  if (args.includes('--lookback-hours')) {
    process.stderr.write('Unsupported option --lookback-hours for replay (use --lookback-minutes)\n');
    process.exit(2);
  }
  const idx = args.indexOf('--batch');
  let batchSize = 0;
  if (idx !== -1) {
    const file = args[idx + 1];
    if (!file || file.startsWith('--')) {
      process.stderr.write('Missing file path for --batch\n');
      process.exit(2);
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string')) {
      process.stderr.write('Invalid --batch JSON: expected top-level array of transaction ID strings\n');
      process.exit(2);
    }
    batchSize = parsed.length;
  }
  const lookbackMinutes = readPositiveInt('--lookback-minutes', 60);
  const mode = args.includes('--dry-run') ? 'dry-run' : 'live-simulated';
  process.stdout.write(JSON.stringify({ ok: true, simulated: true, sub, lookbackMinutes, batchSize, mode }) + '\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ok: true, simulated: true, sub }) + '\n');
