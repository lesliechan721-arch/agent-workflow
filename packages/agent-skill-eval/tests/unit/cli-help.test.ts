import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { validateDocumentedCommand } from '../../src/cli-spec.js';
import { bin } from './run-helpers.js';

function runHelp(...args: string[]) {
  const res = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
  return { exit: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe('CLI single-source per-command --help and strict option validation', () => {
  it('returns readable text overview on bare --help and structured overview on --help --json', () => {
    const text = runHelp('--help');
    expect(text.exit, text.stderr).toBe(0);
    expect(text.stdout).toContain('Usage: aw-skill-eval <command>');
    expect(text.stdout).toContain('cases validate');
    expect(text.stdout).toContain('config show');
    expect(text.stdout).toContain('runs clean');
    expect(text.stdout).toContain('Exit codes:');

    const json = runHelp('--help', '--json');
    expect(json.exit, json.stderr).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.command).toBe('aw-skill-eval');
    expect(Array.isArray(parsed.commands)).toBe(true);
    expect(parsed.commands.length).toBeGreaterThanOrEqual(17);
    expect(typeof parsed.caution).toBe('string');
    expect(parsed.exitCodes).toMatchObject({
      '0': expect.any(String),
      '2': expect.stringMatching(/resume mismatch/i),
      '3': expect.any(String),
      '130/143': expect.stringMatching(/SIGINT.*SIGTERM/u),
    });
  });

  it('keeps every text --help concise (<=45 lines) without duplicate repeatable tags', () => {
    const invocations = [
      [],
      ['version'],
      ['cases'],
      ['cases', 'validate'],
      ['drivers'],
      ['drivers', 'inspect'],
      ['doctor'],
      ['status'],
      ['runs'],
      ['runs', 'clean'],
      ['pricing'],
      ['pricing', 'show'],
      ['pricing', 'sync'],
      ['config'],
      ['config', 'show'],
      ['config', 'set-target'],
      ['config', 'set-profile'],
      ['config', 'set-judge'],
      ['config', 'set-default-judge'],
      ['config', 'unset'],
      ['run'],
      ['regrade'],
      ['reconcile'],
      ['compare'],
      ['report'],
    ];
    for (const cmd of invocations) {
      const res = runHelp(...cmd, '--help');
      const label = cmd.join(' ') || '<root>';
      expect(res.exit, label + ': ' + res.stderr).toBe(0);
      const lineCount = res.stdout.trimEnd().split('\n').length;
      expect(lineCount, `${label} --help line count (${lineCount})`).toBeLessThanOrEqual(45);
      expect(res.stdout, `${label} duplicate repeatable`).not.toMatch(/\(repeatable[^\n]*repeatable/i);
    }
    const runText = runHelp('run', '--help').stdout;
    expect(runText).toContain('targets[].judge');
    expect(runText).toContain('variants[].subject:');
    expect(runText).toContain('skill-dirs');
    expect(runText).toContain('aw-plugins');
    expect(runText).toContain('run --help --json');
  });

  it('advertises repeatable exact case keys on regrade without compare-only filters', () => {
    const help = runHelp('regrade', '--help', '--json');
    expect(help.exit).toBe(0);
    const { options, usage, examples } = JSON.parse(help.stdout);
    expect(options).toContainEqual(expect.objectContaining({
      flag: '--case', arg: '<caseKey>', repeatable: true, description: expect.stringContaining('suiteId::caseId'),
    }));
    expect(usage.join(' ')).toContain('--case');
    expect(examples.join(' ')).toMatch(/--case \S+::\S+/);
    for (const flag of ['--tag', '--split']) {
      expect(options).not.toContainEqual(expect.objectContaining({ flag }));
      expect(runHelp('regrade', 'run', flag, 'bad', '--help').exit).toBe(2);
    }
  });

  it('returns scoped per-command help (not the global list) for every command and group', () => {
    const compare = runHelp('compare', '--help', '--json');
    expect(compare.exit, compare.stderr).toBe(0);
    const compareDoc = JSON.parse(compare.stdout);
    expect(compareDoc.command).toBe('compare');
    expect(compareDoc.commands).toBeUndefined();
    const compareFlags = compareDoc.options.map((o: { flag: string }) => o.flag);
    expect(compareFlags).toContain('--cells');
    expect(compareFlags).toContain('--compare-id');
    expect(compareFlags).toContain('--no-reveal');
    expect(compareFlags).not.toContain('--plan');
    expect(compareFlags).not.toContain('--older-than');

    const runsClean = runHelp('runs', 'clean', '--help', '--json');
    expect(runsClean.exit, runsClean.stderr).toBe(0);
    const cleanDoc = JSON.parse(runsClean.stdout);
    expect(cleanDoc.command).toBe('runs clean');
    expect(cleanDoc.options.map((o: { flag: string }) => o.flag)).toEqual(
      expect.arrayContaining(['--older-than', '--root', '--dry-run', '--json']),
    );
    expect(cleanDoc.options.map((o: { flag: string }) => o.flag)).not.toContain('--plan');
    expect(cleanDoc.notes?.join('\n')).toContain('14d');

    const configGroup = runHelp('config', '-h', '--json');
    expect(configGroup.exit, configGroup.stderr).toBe(0);
    const configDoc = JSON.parse(configGroup.stdout);
    expect(configDoc.command).toBe('config');
    expect(configDoc.subcommands.map((s: { name: string }) => s.name)).toEqual([
      'config show',
      'config set-target',
      'config set-profile',
      'config set-judge',
      'config set-default-judge',
      'config unset',
    ]);
    expect(configDoc.inputShape?.schemaVersion).toBe('aw.eval-config.v1');

    const runDoc = JSON.parse(runHelp('run', '--help', '--json').stdout);
    expect(runDoc.command).toBe('run');
    expect(runDoc.inputShape?.schemaVersion).toBe('aw.eval-plan.v1');
    expect(JSON.stringify(runDoc.inputShape)).toContain('targets[].judge');

    const validateDoc = JSON.parse(runHelp('cases', 'validate', '--help', '--json').stdout);
    expect(validateDoc.command).toBe('cases validate');
    expect(validateDoc.inputShape?.schemaVersion).toBe('aw.eval-suite.v1');

    // Help must short-circuit even when paired with valid command flags or positionals without reading files/stdin
    const paired = runHelp('run', '--plan', '-', '--dry-run', '--help', '--json');
    expect(paired.exit, paired.stderr).toBe(0);
    expect(JSON.parse(paired.stdout).command).toBe('run');

    const positionalHelp = runHelp('report', 'nonexistent-dir', '--help', '--json');
    expect(positionalHelp.exit, positionalHelp.stderr).toBe(0);
    expect(JSON.parse(positionalHelp.stdout).command).toBe('report');
  });

  it('rejects unknown commands, prototype keys, extra args on no-positional commands, and cross-command options on --help', () => {
    for (const args of [
      ['nonexistent', '--help'],
      ['constructor', '-h'],
      ['toString', '--help'],
      ['__proto__', '--help', '--json'],
      ['runs clean', '--help'],
      ['config', 'nonexistent', '--help'],
      ['runs', 'nope', '--help'],
      ['version', 'foo', '--help'],
      ['doctor', 'inspect', '--help'],
      ['run', 'foo', '--help'],
      ['runs', 'clean', 'extra', '--help'],
      ['config', 'show', 'extra', '--help'],
      ['version', '--judge', 'x', '--help'],
      ['config', '--judge', 'x', '--help'],
      ['--judge', 'x', '--help'],
    ]) {
      const res = runHelp(...args);
      expect(res.exit, args.join(' ')).toBe(2);
      expect(JSON.parse(res.stdout), args.join(' ')).toMatchObject({ code: 'invalidArguments', exitCode: 2 });
    }
  });

  it('rejects cross-command unsupported options, prototype keys, missing option values, and extra positionals on execution paths', () => {
    for (const args of [['constructor', '--json'], ['toString', '--json'], ['__proto__', '--json'], ['runs clean', '--json']]) {
      const res = runHelp(...args);
      expect(res.exit, args.join(' ')).toBe(2);
      expect(JSON.parse(res.stdout), args.join(' ')).toMatchObject({ code: 'invalidArguments', exitCode: 2 });
    }

    const configExtra = runHelp('config', 'show', 'extra', '--no-config', '--json');
    expect(configExtra.exit).toBe(2);
    expect(JSON.parse(configExtra.stdout)).toMatchObject({
      code: 'invalidArguments',
      exitCode: 2,
      message: expect.stringMatching(/Unexpected argument "extra".*config show --help/u),
    });

    const runEmptyExtra = runHelp('run', '--plan', '-', '--dry-run', '--json', '--', '', 'other');
    expect(runEmptyExtra.exit).toBe(2);
    expect(JSON.parse(runEmptyExtra.stdout)).toMatchObject({
      code: 'invalidArguments',
      exitCode: 2,
      message: expect.stringMatching(/Unexpected argument "".*run --help/u),
    });

    const missingVal = runHelp('version', '--judge');
    expect(missingVal.exit).toBe(2);
    expect(JSON.parse(missingVal.stdout)).toMatchObject({
      code: 'invalidArguments',
      exitCode: 2,
      message: expect.stringMatching(/version --help/u),
    });

    const interleavedTypo = runHelp('runs', '--older-thn', '1d', 'clean', '--json');
    expect(interleavedTypo.exit).toBe(2);
    expect(JSON.parse(interleavedTypo.stdout)).toMatchObject({
      code: 'invalidArguments',
      exitCode: 2,
      message: expect.stringMatching(/Did you mean --older-than\?.*runs clean --help/u),
    });

    const versionBad = runHelp('version', '--judge', 'unused', '--json');
    expect(versionBad.exit).toBe(2);
    expect(JSON.parse(versionBad.stdout)).toMatchObject({
      code: 'invalidArguments',
      exitCode: 2,
      message: expect.stringMatching(/--judge.*version --help/u),
    });

    const casesBad = runHelp('cases', 'validate', 'suite.json', '--out', 'dir', '--json');
    expect(casesBad.exit).toBe(2);
    expect(JSON.parse(casesBad.stdout)).toMatchObject({
      code: 'invalidArguments',
      exitCode: 2,
      message: expect.stringMatching(/--out.*cases validate --help/u),
    });

    const typo = runHelp('runs', 'clean', '--older-thn', '7d', '--json');
    expect(typo.exit).toBe(2);
    expect(JSON.parse(typo.stdout)).toMatchObject({
      code: 'invalidArguments',
      exitCode: 2,
      message: expect.stringMatching(/Did you mean --older-than\?.*runs clean --help/u),
    });

    const doctorConflict = runHelp('doctor', '--probe', 'codex:m', '--models', '--json');
    expect(doctorConflict.exit).toBe(2);
    expect(JSON.parse(doctorConflict.stdout)).toMatchObject({ code: 'invalidArguments', exitCode: 2 });
  });

  it('validates documented CLI command templates against single-source cli-spec', () => {
    for (const valid of [
      'version --json',
      '--version --json',
      'run --help',
      'reconcile --plan - --plan-base-dir . --run a --run b --grade v1 --json',
      'reconcile --plan p --profile dual --run a --no-config --json',
      'runs clean --help --json',
      'cases validate <suite.json...> --json',
      'drivers inspect [driver[/preset][:model[@effort]]] [--models] --json',
      'runs clean [--older-than <duration>] [--root <abs-dir>] --dry-run --json',
      'run --plan - [--plan-base-dir <dir>] --dry-run --json',
      'run --plan <plan.json> [--out <new-dir>] [--target <preset>] [--judge <spec-or-preset>] [--dry-run] --json',
      'run --resume <run-dir> [--retry-errors] --dry-run --json',
      'regrade <run-dir> --judge <spec-or-preset> --compare-grade <base-id> --dry-run --json',
      'compare <run-dir> --cells <cellA,cellB> --compare-id <id> --judge <spec-or-preset> --dry-run --json',
      'report <run-dir> --compare <id> --no-reveal --json',
      'config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--default] [--no-default] --json',
      'config set-profile <name> --target <targetRef[:judgeRef]> [--default-judge <judgeRef>] --json',
      'config unset profile <name> --json',
      'run --plan <plan.json> --profile <name> --dry-run --json',
      'config unset target <name> --json',
      'config unset default-judge --json',
    ]) {
      expect(() => validateDocumentedCommand(valid), valid).not.toThrow();
    }

    for (const invalid of [
      'run',
      'run <spec>',
      'reconcile --plan p',
      'reconcile --run a',
      'reconcile --plan p --run a --plan-base-dir .',
      'reconcile --plan p --run a --tier fast --profile dual',
      'run --plan p --profile a --tier fast',
      'config set-profile a',
      'run --plan - --json',
      'run --plan <plan.json> --plan-base-dir <dir> --dry-run --json',
      'run --plan <plan.json> --retry-errors --json',
      'run --plan <plan.json> --grade <id> --json',
      'regrade <run-dir> --cells <a,b> --json',
      'regrade <run-dir> [--concurrency <n>] [--concurrency <n>] --json',
      'compare --resume <id> --json',
      'report <cmp-dir> --no-reveal --breakdown <dims> --json',
      'doctor --probe --json',
      'config show [--config <file> | --no-config] --json',
      'config unset (target <name> | judge <name>) --json',
      'runs clean --force --json',
      'version --judge <spec> --help',
      'constructor --help',
      'run --plan <plan.json> [--dry-run --json',
    ]) {
      expect(() => validateDocumentedCommand(invalid), invalid).toThrow();
    }
  });
});
