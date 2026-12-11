import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCommand, executeCommand } from '../commands/scripts/subagent.mjs';
import { readInputFile } from '../commands/scripts/runtime/files.mjs';
import { response, runDiagnostics } from '../commands/scripts/runtime/output.mjs';

const cli = { parseCommand };
const messageLimit = 24576;
const handle = `aw8-${'a'.repeat(11)}-${'b'.repeat(22)}`;
const run = ['run', '--executor', 'fixture', '--prompt', 'task'];

test('text receipts show only delivery details and exceptional values', () => {
  const starting = { run: handle, execution: 'new-execution', name: 'slice', state: 'starting',
    answer: 'missing', bytes: 0, local_stopped: false, executor: 'fixture', communication: 'pending', resume: 'pending' };
  assert.equal(response({ operation: 'run', waitMs: 0 }, starting).text, `run ${handle} state=starting\n`);
  const completed = { ...starting, state: 'completed', answer: 'complete', bytes: 11, path: '/saved.md',
    source: 'live', model: 'actual', communication: false, resume: false, generation_started: true,
    backend_exit_code: 0, read: 'read --run handle' };
  const request = { operation: 'read' };
  const presentation = { requestedModel: 'requested', communicationUnsupported: true };
  assert.equal(response(request, completed, 0, presentation).text,
    `run ${handle} state=completed answer=complete bytes=11 path=/saved.md local_stopped=false model=actual communication=unsupported resume=false\n`);
  assert.deepEqual(JSON.parse(response({ ...request, json: true }, completed, 0, presentation).text), { operation: 'read', ...completed });
  for (const detail of [{ meta: true }, { showDiagnostics: true }]) {
    const text = response({ ...request, ...detail }, completed, 0, presentation).text;
    assert.match(text, /execution=new-execution name=slice/);
    assert.match(text, /source=live .*generation_started=true backend_exit_code=0/);
    assert.match(text, /\bread="read --run handle"/);
  }
  const normal = { ...completed, model: 'requested', local_stopped: true, communication: true, resume: true };
  assert.equal(response(request, { ...normal, text: 'body' }, 0, { requestedModel: 'requested' }).text,
    `run ${handle} state=completed answer=complete bytes=11\n---\nbody`);
  const slice = { ...normal, slice: '0..4', next_offset: 4, eof: false, text: 'part' };
  assert.equal(response(request, slice).text,
    `run ${handle} state=completed answer=complete bytes=11 slice=0..4 next_offset=4 eof=false model=requested\n---\npart`);
  const recovered = { ...completed, model: undefined, source: 'recovered', recovery_status: 'recovered', local_stopped: true, resume: true };
  assert.equal(response(request, recovered).text,
    `run ${handle} state=completed answer=complete bytes=11 path=/saved.md source=recovered\n`);
  assert.match(response({ ...request, recover: true }, recovered).text, /source=recovered recovery_status=recovered/);

  const listed = { ...normal, workspace: '/workspace', updated_at: 123 };
  assert.equal(response({ operation: 'list' }, { runs: [listed] }).text,
    `list\nrun ${handle} name=slice state=completed answer=complete bytes=11 path=/saved.md executor=fixture model=requested\n`);
  assert.match(response({ operation: 'list', allWorkspaces: true }, { runs: [listed] }).text, / workspace=\/workspace\n$/);
  assert.deepEqual(JSON.parse(response({ operation: 'list', json: true }, { runs: [listed] }).text).runs, [listed]);

  const manyInit = Array.from({ length: 22 }, (_, i) => ({
    code: 'initNotice', field: `section${i}`, message: `Initialization diagnostic ${i} with enough detail to trigger summarization.`,
  }));
  const mirrorEntry = { code: 'mirrorOutputFailed', message: 'The final answer is available inside the execution directory.' };
  const summarized = runDiagnostics({
    snapshot: { diagnostics: manyInit },
    result: { mirrorOutputWritten: false, diagnostics: [mirrorEntry, ...manyInit] },
  }, undefined, false);
  assert.equal(summarized[0].code, 'mirrorOutputFailed');
  assert.equal(summarized[0].message, mirrorEntry.message);
  assert.ok(summarized.some(({ code }) => code === 'diagnosticsSummarized'));
  const failedMirrorText = response(request, { ...normal, text: 'short body', diagnostics: summarized }, 0,
    { requestedModel: 'requested', mirrorOutputFailed: true }).text;
  assert.match(failedMirrorText, / path=\/saved\.md\b/);
  assert.match(failedMirrorText, /^diagnostic code=mirrorOutputFailed\b/m);
  assert.match(failedMirrorText, /\n---\nshort body$/);
});

// Test Value Gate: callers depend on asynchronous acceptance by default and
// bounded blocking only when they request it.
test('run accepts stdin and defaults to an asynchronous receipt', () => {
  const args = ['run', '--executor', 'fixture', '--prompt', '-'];
  const run = cli.parseCommand(args);
  assert.equal(run.prompt, '-');
  assert.equal(run.waitMs, 0);
  assert.equal(run.noInteractive, false);
  assert.equal(cli.parseCommand([...args, '--no-interactive']).noInteractive, true);
  assert.equal(cli.parseCommand([...args, '--wait']).waitMs, 600000);
  assert.throws(() => cli.parseCommand([...args, '--wait', '--wait-ms', '5']), { code: 'argumentsInvalid' });
});

// Test Value Gate: markdown bullet prompts and replies starting with '-' must not
// be misread as CLI flags, while omitted values before real flags still fail.
test('prompt and text accept leading-hyphen prose while rejecting omitted flag values', () => {
  const bulletPrompt = '- **Goal**: inspect timeout settings\n- **Scope**: config/';
  assert.equal(cli.parseCommand(['run', '--executor', 'fixture', '--prompt', bulletPrompt]).prompt, bulletPrompt);
  assert.equal(cli.parseCommand(['run', '--executor', 'fixture', '--prompt', '---']).prompt, '---');
  assert.equal(cli.parseCommand(['send', '--run', handle, '--text', '- answer 1\n- answer 2']).text, '- answer 1\n- answer 2');
  for (const invalidArgs of [
    ['run', '--executor', 'fixture', '--prompt', '--wait'],
    ['run', '--executor', 'fixture', '--prompt', '-h'],
    ['run', '--executor', 'fixture', '--prompt', '--'],
    ['run', '--executor', 'fixture', '--prompt', '--unknown-flag'],
    ['send', '--run', handle, '--text', '--json'],
    ['send', '--run', handle, '--text', '-h'],
  ]) {
    assert.throws(() => parseCommand(invalidArgs), { code: 'argumentsInvalid' }, invalidArgs.join(' '));
  }
});

// Test Value Gate: illegal mixes and out-of-range values cannot schedule an
// execution or consume stdin. Help works without opening the runtime.
test('seven public commands reject invalid flags and preserve the explicit controls', async () => {
  const invalid = [
    ['run'], [...run, '--resume', handle], [...run, '--executor', 'other'],
    [...run, '--prompt-file', 'task.txt'], [...run, '--instructions-file', '-'],
    [...run, ...Array.from({ length: 17 }, (_, i) => ['--instructions-file', `${i}.md`]).flat()],
    [...run, '--mode', 'all'], [...run, '--platform', 'codex'], [...run, '--file', 'task.txt'], [...run, '--interactive'],
    [...run, '--wait-ms', '1800001'], [...run, '--wait-ms', '-1'], [...run, '--inline-bytes', '32769'],
    ['run', '--resume', handle, '--prompt', 'task', '--model', 'changed'],
    ['send', '--run', handle, '--text-file', '-'],
    ['send', '--run', handle, '--text', 'a', '--text', 'b'],
    ['wait', '--run', handle, '--run', handle],
    ['wait', '--run', handle, '--run', 'other', '--since', '0'],
    ['wait', '--run', handle, '--mode', 'first'],
    ['wait', ...Array.from({ length: 17 }, (_, i) => ['--run', String(i)]).flat()],
    ['read', '--run', handle, '--execution', '../unsafe'],
    ['read', '--run', handle, '--offset', '3'],
    ['read', '--run', handle, '--meta', '--output-file', 'answer.md'],
    ['list', '--limit', '0'], ['list', '--state', 'ready'],
    ['inspect', '--all', '--executor', 'fixture'], ['inspect', '--json'],
    ['inspect', '--all', '--include-explicit'],
  ];
  for (const args of invalid) assert.throws(() => parseCommand(args), { code: 'argumentsInvalid' }, args.join(' '));
  for (const verb of ['start', 'result']) assert.throws(() => parseCommand([verb]), { code: 'operationUnsupported' });
  assert.throws(
    () => parseCommand(['wait', handle, '--wait-ms', '600000']),
    { code: 'argumentsInvalid', message: /positional arguments.*Use wait --help/u },
  );
  assert.throws(
    () => parseCommand(['wait', '--run', handle, '--wait-ms', '600000']),
    { code: 'argumentsInvalid', message: /--wait-ms.*Use wait --help/u },
  );
  assert.throws(
    () => parseCommand(['wait', '--run', handle, '--wait_ms', '600000']),
    { code: 'argumentsInvalid', message: /--wait_ms.*Use wait --help/u },
  );
  assert.throws(
    () => parseCommand(['send', '--run', handle, '--text', 'a', '--text', 'b']),
    { code: 'argumentsInvalid', message: /--text.*Use send --help/u },
  );
  assert.deepEqual(parseCommand([...run, '--instructions-file', './-', '--instructions-file', 'a.md']).instructionsFiles, ['./-', 'a.md']);
  assert.equal(parseCommand(['run', '--executor', 'x', '--prompt-file', './-']).promptFile, './-');
  assert.equal(parseCommand(['run', '--resume', handle, '--prompt', 'input']).resume, handle);
  assert.equal(parseCommand(['wait', '--run', handle]).timeoutMs, 600000);
  assert.equal(parseCommand(['wait', '--run', handle]).mode, 'any');
  assert.equal(parseCommand(['read', '--run', handle, '--inline-bytes', '0']).inlineBytes, 0);

  const overview = await executeCommand(parseCommand(['--help']));
  for (const args of [run, ['inspect'], ['list'], ['wait', '--run', handle], ['read', '--run', handle],
    ['stop', '--run', handle], ['send', '--run', handle, '--text', '-']]) {
    const [verb] = args;
    const help = await executeCommand(parseCommand([verb, '--help']));
    assert.equal(help.exitCode, 0);
    assert.notEqual(help.text, overview.text);
    assert.match(help.text, new RegExp(`Usage: ${verb} `));
    assert.deepEqual(parseCommand([verb, '-h']), parseCommand([verb, '--help']));
    assert.equal(parseCommand([...args, '--diagnostics']).showDiagnostics, true);
    assert.throws(() => parseCommand([...args, '--diagnostics', '--diagnostics']), { code: 'argumentsInvalid' });
  }
});

// Test Value Gate: user files must be read strictly once, preserve BOM and raw
// text, reject special types, and use the caller directory before any mutation.
test('input files preserve UTF-8 and reject invalid content or node types', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-input-files-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'input.txt');
  for (const [bytes, code] of [[Buffer.from([0xff]), 'inputFileInvalid'], [Buffer.from([0]), 'inputFileInvalid'], [Buffer.from('  '), 'inputFileInvalid'], [Buffer.alloc(messageLimit + 1, 120), 'messageTooLarge']]) {
    await fs.writeFile(target, bytes);
    await assert.rejects(readInputFile('input.txt', messageLimit, 'messageTooLarge', directory), { code });
  }
  const text = '\ufeff  原文\n\n'; await fs.writeFile(target, text);
  assert.equal(await readInputFile('input.txt', messageLimit, 'messageTooLarge', directory), text);
  await assert.rejects(readInputFile(directory, messageLimit, 'messageTooLarge'), { code: 'inputFileInvalid' });
  await assert.rejects(readInputFile(path.join(directory, 'missing'), messageLimit, 'messageTooLarge'), { code: 'inputFileReadFailed' });
  if (process.platform !== 'win32') {
    const link = path.join(directory, 'link'); await fs.symlink(target, link);
    await assert.rejects(readInputFile(link, messageLimit, 'messageTooLarge'), { code: 'inputFileInvalid' });
  }
  await fs.writeFile(path.join(directory, '-'), '-'); assert.equal(await readInputFile('./-', messageLimit, 'messageTooLarge', directory), '-');
});
