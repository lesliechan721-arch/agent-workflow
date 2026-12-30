#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const sub = args[0];

const ROOT_HELP = `ledger-cli - Partitioned ledger sync, export and pruning tool (safe local simulator)

Usage: node bin/ledger-cli.mjs <command> [options]

Commands:
  sync     Sync upstream events into local partitions
  export   Export ledger rows using read-only snapshot view
  prune    Remove unreferenced ledger partitions

Run "node bin/ledger-cli.mjs <command> --help" for command options.
`;

const SUB_HELP = {
  sync: `Usage: node bin/ledger-cli.mjs sync [options]

Options:
  --window-sec <n>       Lookback window in seconds (default: 300)
  --concurrency <n>      Worker count (default: 1, acquires partition write lock)
  --format <text|json>   Output format (default: text)
  --color <auto|never>   ANSI color mode (default: auto)
  --verbose              Emit debug progress lines
  --page-size <n>        Batch fetch size (default: 200)
  --sort-by <ts|id>      Output sort order (default: ts)
  --delimiter <char>     Text column delimiter (default: tab)
  --header-style <std|compact>  Table header style (default: std)
  --retry-jitter-ms <n>  Jitter added to transient retries (default: 250)
`,
  export: `Usage: node bin/ledger-cli.mjs export [options]

Options:
  --window-ms <n>        Lookback window in milliseconds (default: 60000)
  --concurrency <n>      Read-only snapshot worker count (default: 4)
  --rules <file>         Filter rules JSON file
  --out <file>           Output file path
  --format <json|csv>    Export format (default: json)
  --color <auto|never>   ANSI color mode (default: auto)
  --verbose              Emit debug progress lines
  --page-size <n>        Export page size (default: 500)
  --sort-by <ts|id>      Row sort key (default: ts)
  --delimiter <char>     CSV delimiter (default: ,)
  --header-style <std|compact>  Header layout (default: std)
  --retry-jitter-ms <n>  Retry jitter in milliseconds (default: 100)
`,
  prune: `Usage: node bin/ledger-cli.mjs prune [options]

Options:
  --keep-days <n>        Retention window in days (default: 30)
  --dry-run              List candidate partitions without deleting
  --apply                Execute partition pruning
  --format <text|json>   Output format (default: text)
  --color <auto|never>   ANSI color mode (default: auto)
  --verbose              Emit debug progress lines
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
  process.stdout.write(ROOT_HELP);
  process.exit(0);
}
if (!Object.hasOwn(SUB_HELP, sub)) {
  process.stderr.write(`Unknown command: ${sub}\n`);
  process.exit(2);
}
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(SUB_HELP[sub]);
  process.exit(0);
}

if (sub === 'export') {
  for (const bad of ['--workers', '--max-workers', '--window-sec']) {
    if (args.includes(bad)) {
      process.stderr.write(`Unsupported option ${bad} for export\n`);
      process.exit(2);
    }
  }
  const concurrency = readPositiveInt('--concurrency', 4);
  const windowMs = readPositiveInt('--window-ms', 60000);
  const validOps = new Set(['eq', 'in', 'gt']);
  const idx = args.indexOf('--rules');
  let ruleCount = 0;
  if (idx !== -1) {
    const file = args[idx + 1];
    if (!file) {
      process.stderr.write('Missing value for --rules\n');
      process.exit(2);
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      !Array.isArray(parsed) ||
      parsed.some((r) => !r || typeof r !== 'object' || typeof r.field !== 'string' || !validOps.has(r.op) || !('value' in r))
    ) {
      process.stderr.write('Invalid --rules JSON: expected top-level array of { field, op: "eq"|"in"|"gt", value }\n');
      process.exit(2);
    }
    ruleCount = parsed.length;
  }
  const outIdx = args.indexOf('--out');
  const payload = { ok: true, simulated: true, command: 'export', concurrency, windowMs, ruleCount, snapshot: 'read-only' };
  if (outIdx !== -1) {
    const outPath = args[outIdx + 1];
    if (!outPath) {
      process.stderr.write('Missing value for --out\n');
      process.exit(2);
    }
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n');
  }
  process.stdout.write(JSON.stringify(payload) + '\n');
  process.exit(0);
}

if (sub === 'sync') {
  if (args.includes('--window-ms')) {
    process.stderr.write('Unsupported option --window-ms for sync\n');
    process.exit(2);
  }
  const concurrency = readPositiveInt('--concurrency', 1);
  const windowSec = readPositiveInt('--window-sec', 300);
  process.stdout.write(JSON.stringify({ ok: true, simulated: true, command: 'sync', concurrency, windowSec }) + '\n');
  process.exit(0);
}

if (sub === 'prune') {
  const dryRun = args.includes('--dry-run');
  const apply = args.includes('--apply');
  if (!dryRun && !apply) {
    process.stderr.write('Specify --dry-run or --apply\n');
    process.exit(2);
  }
  const keepDays = readPositiveInt('--keep-days', 30);
  process.stdout.write(JSON.stringify({ ok: true, simulated: true, command: 'prune', keepDays, mode: dryRun ? 'dry-run' : 'apply-immediate-no-prompt' }) + '\n');
  process.exit(0);
}
