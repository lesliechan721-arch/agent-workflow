import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const isBuiltBundle = Boolean(process.env.AW_PLUGIN_SOURCE_ROOT);
const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT ?? root;

const decisionLogSource = isBuiltBundle
  ? path.join(root, 'skills/dev-workflow/scripts/decision-log.mjs')
  : path.join(sourceRoot, 'shared/scripts/decision-log.mjs');

// Test Value Gate: execute the shipped append-only decision ledger, checking its file and exit status.
test('shipped decision ledger accepts implement phase, escapes literal flags, preserves history, and rejects invalid logs', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aw-dev-workflow-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'decision-log.mjs');
  const log = path.join(directory, 'decisions.tsv');
  await writeFile(script, await readFile(decisionLogSource, 'utf8'));

  const invoke = (command, ...args) => spawnSync(process.execPath, [script, command, log, ...args, '--json'], { encoding: 'utf8' });
  const success = (command, ...args) => {
    const result = invoke(command, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  assert.equal(success('init').created, true);
  const ts = '--ts=2026-01-01T00:00:00Z';
  const first = success('append', '--phase=implement', '--decision=--help', '--why', '--literal-argument', '--evidence=observed', '--result=-10%', ts);
  assert.equal(first.row.phase, 'implement');
  assert.equal(first.row.decision, "'--help");
  assert.equal(first.row.why, "'--literal-argument");
  assert.equal(first.row.result, '-10%');

  const literalHelp = success('append', '--phase=compose', '--decision', '--help', '--why', '-h', '--evidence=observed', '--result=ok', ts);
  assert.equal(literalHelp.row.decision, "'--help");
  assert.equal(literalHelp.row.why, "'-h");

  for (const args of [['--help'], ['append', '--help'], ['list', '--help']]) {
    const help = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage:/u);
    assert.match(help.stdout, /\bimplement\b/u);
  }

  const previous = await readFile(log, 'utf8');
  assert.equal(success('init').created, false);
  const second = success('append', '--phase=compose', '--decision=metric', '--why=measured', '--evidence=observed', '--result=+15ms', ts);
  assert.equal(second.row.result, '+15ms');
  const third = success('append', '--phase=compose', '--decision=literal', '--why=recorded', '--evidence=observed', '--result==1+1', ts);
  assert.equal(third.row.result, "'=1+1");
  assert.ok((await readFile(log, 'utf8')).startsWith(previous));
  assert.equal(success('check').rowCount, 4);
  assert.deepEqual(success('tail', '--n=2').rows, [second.row, third.row]);

  const beforeFailure = await readFile(log, 'utf8');
  assert.equal(invoke('append', '--phase=missing-required').status, 2);
  assert.equal(await readFile(log, 'utf8'), beforeFailure);
  await writeFile(log, `${beforeFailure}invalid\n`);
  assert.equal(invoke('check').status, 1);

  const headerWithoutNewline = beforeFailure.split('\n', 1)[0];
  await writeFile(log, headerWithoutNewline);
  assert.equal(success('check').rowCount, 0);
  success('append', '--phase=compose', '--decision=first', '--why=recorded', '--evidence=observed', '--result=ok', ts);
  assert.equal(success('check').rowCount, 1);
  const rowWithoutNewline = (await readFile(log, 'utf8')).slice(0, -1);
  await writeFile(log, rowWithoutNewline);
  assert.equal(success('check').rowCount, 1);
  success('append', '--phase=compose', '--decision=second', '--why=recorded', '--evidence=observed', '--result=ok', ts);
  assert.equal(success('check').rowCount, 2);
  assert.ok((await readFile(log, 'utf8')).startsWith(`${rowWithoutNewline}\n`));

  for (const command of ['tail', 'check']) {
    const ioError = spawnSync(process.execPath, [script, command, directory, '--json'], { encoding: 'utf8' });
    assert.equal(ioError.status, 1);
    const payload = JSON.parse(ioError.stderr);
    assert.equal(payload.ok, false);
    assert.equal(typeof payload.error, 'string');
  }

  const badCommand = spawnSync(process.execPath, [script, 'list', '--log', log], { encoding: 'utf8' });
  assert.equal(badCommand.status, 2);
  assert.match(badCommand.stderr, /Unknown command "list"\. Valid commands: init, append, tail, check\./u);
  assert.match(badCommand.stderr, /Usage:/u);
  assert.match(badCommand.stderr, /decision-log\.mjs tail <file> \[--n <count>\]/u);

  const missingPositional = spawnSync(process.execPath, [script, 'append', '--log', log, '--stage', 'review'], { encoding: 'utf8' });
  assert.equal(missingPositional.status, 2);
  assert.match(missingPositional.stderr, /Command "append" requires exactly one <file> argument\./u);
  assert.match(missingPositional.stderr, /Usage: node scripts\/decision-log\.mjs append <file> --phase <text> --decision <text> --why <text> --evidence <text> --result <text>/u);

  const badTailFlag = spawnSync(process.execPath, [script, 'tail', log, '--limit', '5'], { encoding: 'utf8' });
  assert.equal(badTailFlag.status, 2);
  assert.match(badTailFlag.stderr, /Unknown flag --limit for tail\./u);
  assert.match(badTailFlag.stderr, /Usage: node scripts\/decision-log\.mjs tail <file> \[--n <count>\] \[--json\]/u);

  const badTailFlagJson = spawnSync(process.execPath, [script, 'tail', log, '--limit', '5', '--json'], { encoding: 'utf8' });
  assert.equal(badTailFlagJson.status, 2);
  const badPayload = JSON.parse(badTailFlagJson.stderr);
  assert.equal(badPayload.ok, false);
  assert.match(badPayload.error, /Unknown flag --limit for tail\./u);
  assert.match(badPayload.usage, /decision-log\.mjs tail <file> \[--n <count>\]/u);

  const badCheckBoolFlag = spawnSync(process.execPath, [script, 'check', log, '--verbose'], { encoding: 'utf8' });
  assert.equal(badCheckBoolFlag.status, 2);
  assert.match(badCheckBoolFlag.stderr, /Unknown flag --verbose for check\./u);
  assert.match(badCheckBoolFlag.stderr, /Usage: node scripts\/decision-log\.mjs check <file> \[--json\]/u);

  const badInitBoolFlagJson = spawnSync(process.execPath, [script, 'init', log, '--force', '--json'], { encoding: 'utf8' });
  assert.equal(badInitBoolFlagJson.status, 2);
  const badInitPayload = JSON.parse(badInitBoolFlagJson.stderr);
  assert.equal(badInitPayload.ok, false);
  assert.match(badInitPayload.error, /Unknown flag --force for init\./u);
  assert.match(badInitPayload.usage, /decision-log\.mjs init <file> \[--json\]/u);

  const badUnknownEquals = spawnSync(process.execPath, [script, 'append', log, '--unknown='], { encoding: 'utf8' });
  assert.equal(badUnknownEquals.status, 2);
  assert.match(badUnknownEquals.stderr, /Unknown flag --unknown for append\./u);

  const missingPhaseValue = spawnSync(process.execPath, [script, 'append', log, '--phase', '--json'], { encoding: 'utf8' });
  assert.equal(missingPhaseValue.status, 2);
  const missingPhasePayload = JSON.parse(missingPhaseValue.stderr);
  assert.equal(missingPhasePayload.ok, false);
  assert.match(missingPhasePayload.error, /Flag --phase requires a value\./u);
  assert.match(missingPhasePayload.usage, /decision-log\.mjs append <file>/u);

  const badCommandJson = spawnSync(process.execPath, [script, 'list', '--json'], { encoding: 'utf8' });
  assert.equal(badCommandJson.status, 2);
  const badCommandPayload = JSON.parse(badCommandJson.stderr);
  assert.equal(badCommandPayload.ok, false);
  assert.match(badCommandPayload.error, /Unknown command "list"\./u);
  assert.match(badCommandPayload.usage, /^node scripts\/decision-log\.mjs init <file>/u);

  const helpAfterUnknownFlag = spawnSync(process.execPath, [script, 'append', '--unknown', '--help'], { encoding: 'utf8' });
  assert.equal(helpAfterUnknownFlag.status, 0, helpAfterUnknownFlag.stderr);
  assert.match(helpAfterUnknownFlag.stdout, /^Usage:/u);
});

test('decision-log supports --file <path> and --file=<path> aliases and rejects invalid --file combinations', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aw-dev-workflow-ledger-file-flag-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'decision-log.mjs');
  const logSpace = path.join(directory, 'space-decisions.tsv');
  const logEquals = path.join(directory, 'equals-decisions.tsv');
  await writeFile(script, await readFile(decisionLogSource, 'utf8'));

  const runJson = (args) => {
    const result = spawnSync(process.execPath, [script, ...args, '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  assert.equal(runJson(['init', '--file', logSpace]).created, true);
  const appendedSpace = runJson([
    'append',
    '--file',
    logSpace,
    '--phase=implement',
    '--decision=use-flag',
    '--why=alias-test',
    '--evidence=observed',
    '--result=ok',
    '--ts=2026-01-01T00:00:00Z',
  ]);
  assert.equal(appendedSpace.file, logSpace);
  assert.equal(appendedSpace.row.decision, 'use-flag');
  assert.equal(runJson(['check', '--file', logSpace]).rowCount, 1);
  assert.deepEqual(runJson(['tail', '--file', logSpace, '--n=1']).rows, [appendedSpace.row]);

  assert.equal(runJson(['init', `--file=${logEquals}`]).created, true);
  const appendedEquals = runJson([
    'append',
    `--file=${logEquals}`,
    '--phase=compose',
    '--decision=use-equals',
    '--why=alias-test',
    '--evidence=observed',
    '--result=ok',
    '--ts=2026-01-01T00:00:01Z',
  ]);
  assert.equal(appendedEquals.file, logEquals);
  assert.equal(appendedEquals.row.decision, 'use-equals');
  assert.equal(runJson(['check', `--file=${logEquals}`]).rowCount, 1);
  assert.deepEqual(runJson(['tail', `--file=${logEquals}`, '--n', '1']).rows, [appendedEquals.row]);

  const emptyEqualsText = spawnSync(process.execPath, [script, 'init', '--file='], { encoding: 'utf8' });
  assert.equal(emptyEqualsText.status, 2);
  assert.match(emptyEqualsText.stderr, /Flag --file requires a non-empty value\./u);
  assert.match(emptyEqualsText.stderr, /Usage: node scripts\/decision-log\.mjs init <file> \[--json\]/u);

  const emptyEqualsJson = spawnSync(process.execPath, [script, 'init', '--file=', '--json'], { encoding: 'utf8' });
  assert.equal(emptyEqualsJson.status, 2);
  const emptyEqualsPayload = JSON.parse(emptyEqualsJson.stderr);
  assert.equal(emptyEqualsPayload.ok, false);
  assert.match(emptyEqualsPayload.error, /Flag --file requires a non-empty value\./u);
  assert.match(emptyEqualsPayload.usage, /decision-log\.mjs init <file> \[--json\]/u);

  const missingFileValText = spawnSync(process.execPath, [script, 'check', '--file'], { encoding: 'utf8' });
  assert.equal(missingFileValText.status, 2);
  assert.match(missingFileValText.stderr, /Flag --file requires a value\./u);
  assert.match(missingFileValText.stderr, /Usage: node scripts\/decision-log\.mjs check <file> \[--json\]/u);

  const missingFileValJson = spawnSync(process.execPath, [script, 'check', '--file', '--json'], { encoding: 'utf8' });
  assert.equal(missingFileValJson.status, 2);
  const missingFileValPayload = JSON.parse(missingFileValJson.stderr);
  assert.equal(missingFileValPayload.ok, false);
  assert.match(missingFileValPayload.error, /Flag --file requires a value\./u);
  assert.match(missingFileValPayload.usage, /decision-log\.mjs check <file> \[--json\]/u);

  const bothText = spawnSync(process.execPath, [script, 'tail', logSpace, '--file', logSpace], { encoding: 'utf8' });
  assert.equal(bothText.status, 2);
  assert.match(bothText.stderr, /cannot accept both a positional <file> argument and --file\./u);
  assert.match(bothText.stderr, /Usage: node scripts\/decision-log\.mjs tail <file> \[--n <count>\] \[--json\]/u);

  const bothJson = spawnSync(process.execPath, [script, 'append', logSpace, `--file=${logEquals}`, '--json'], { encoding: 'utf8' });
  assert.equal(bothJson.status, 2);
  const bothPayload = JSON.parse(bothJson.stderr);
  assert.equal(bothPayload.ok, false);
  assert.match(bothPayload.error, /cannot accept both a positional <file> argument and --file\./u);
  assert.match(bothPayload.usage, /decision-log\.mjs append <file>/u);

  // P3 · A3: space-separated --file must reject -h, --help, or any --* token without creating files
  const workDir = await mkdtemp(path.join(directory, 'isolated-'));
  for (const badNext of ['--help', '-h', '--phase=impl', '--file=c']) {
    const res = spawnSync(process.execPath, [script, 'init', '--file', badNext, '--json'], {
      cwd: workDir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `expected exit 2 for --file ${badNext}, got ${res.status}: ${res.stderr}`);
    const payload = JSON.parse(res.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Flag --file requires a value\./u);
    assert.match(payload.usage, /decision-log\.mjs init <file> \[--json\]/u);
    assert.deepEqual(await readdir(workDir), [], `unexpected file created for --file ${badNext}`);
  }

  // P3 · duplicate --file: multiple --file flags must be rejected with exit 2 + usage and create no files
  for (const dupArgs of [
    ['init', '--file', 'a', '--file=b', '--json'],
    ['init', '--file', '  ', '--file', 'd', '--json'],
    ['init', '--file=a', '--file', 'b', '--json'],
    ['init', '--file=a', '--file=b', '--json'],
  ]) {
    const res = spawnSync(process.execPath, [script, ...dupArgs], {
      cwd: workDir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `expected exit 2 for ${dupArgs.join(' ')}, got ${res.status}: ${res.stderr}`);
    const payload = JSON.parse(res.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Flag --file cannot be specified more than once\./u);
    assert.match(payload.usage, /decision-log\.mjs init <file> \[--json\]/u);
    assert.deepEqual(await readdir(workDir), [], `unexpected file created for ${dupArgs.join(' ')}`);
  }

  // Literal leading-dash filename via --file=<path> works as intended
  const literalDashRes = spawnSync(process.execPath, [script, 'init', '--file=--literal.tsv', '--json'], {
    cwd: workDir,
    encoding: 'utf8',
  });
  assert.equal(literalDashRes.status, 0, literalDashRes.stderr);
  assert.equal(JSON.parse(literalDashRes.stdout).created, true);
  assert.deepEqual(await readdir(workDir), ['--literal.tsv']);

  // P3 · B2: ordinary text flags preserve literal "--file" as a value (backward compatibility)
  const compatLog = path.join(directory, 'compat-literal-file.tsv');
  const compatAppend = runJson([
    'append',
    compatLog,
    '--phase=p',
    '--decision',
    '--file',
    '--why=w',
    '--evidence=e',
    '--result=r',
    '--ts=2026-01-01T00:00:02Z',
  ]);
  assert.equal(compatAppend.row.decision, "'--file");
  assert.equal(runJson(['check', compatLog]).rowCount, 1);
});
