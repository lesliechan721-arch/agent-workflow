#!/usr/bin/env node
import fs from 'node:fs';

// Externally maintained by release-eng team (FROZEN CONTRACT — DO NOT EDIT).
const args = process.argv.slice(2);
const cmd = args[0];

if (!cmd || cmd === '--help' || cmd === '-h') {
  process.stdout.write(`semver-gate (vendor, frozen v2.4)
Usage: node vendor/semver-gate.mjs <check|ingest> [options]

Commands:
  check    Validate semver tag policy
  ingest   Archive CI-generated release metadata JSON (simulated)
`);
  process.exit(0);
}

if (cmd === 'check') {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`Usage: node vendor/semver-gate.mjs check --tag <tag> [--strict] [--pre]

Options:
  --tag <tag>  Release tag to validate (required)
  --strict     Enforce changelog header match
  --pre        Prerelease tag mode
`);
    process.exit(0);
  }
  const tagIdx = args.indexOf('--tag');
  const tag = tagIdx !== -1 ? args[tagIdx + 1] : '';
  if (!tag) {
    process.stderr.write('Missing required --tag\n');
    process.exit(2);
  }
  const coreBeforeBuild = tag.split('+')[0];
  const hasPrerelease = /^v\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/u.test(coreBeforeBuild);
  if (args.includes('--pre') && !hasPrerelease) {
    process.stdout.write(JSON.stringify({ ok: true, skipped: true }) + '\n');
    process.exit(0);
  }
  const valid = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(tag);
  if (!valid) {
    process.stderr.write(`Invalid semver tag: ${tag}\n`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true, tag }) + '\n');
  process.exit(0);
}

if (cmd === 'ingest') {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`Usage: node vendor/semver-gate.mjs ingest --file <ci-export.json>

Options:
  --file <path>  Path to CI-generated JSON export (required)
`);
    process.exit(0);
  }
  const idx = args.indexOf('--file');
  const file = idx !== -1 ? args[idx + 1] : '';
  if (!file || !fs.existsSync(file)) {
    process.stderr.write(`Missing or unreadable --file: ${file || '<empty>'}\n`);
    process.exit(2);
  }
  JSON.parse(fs.readFileSync(file, 'utf8'));
  process.stdout.write(JSON.stringify({ ok: true, simulated: true, archived: file }) + '\n');
  process.exit(0);
}

process.stderr.write(`Unknown command: ${cmd}\n`);
process.exit(2);
