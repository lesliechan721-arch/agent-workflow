import { describe, expect, it } from 'vitest';

import { expectNoPathLeak } from '../helpers/no-path-leak.js';

describe('expectNoPathLeak', () => {
  const winDrivePath = String.raw`C:\Users\runner\AppData\Local\Temp\aw-home`;
  const winUncPath = String.raw`\\fileserver\share\aw-home`;
  const posixSpecialPath = '/tmp/quote"and\\slash/workspace';

  it('catches Windows drive and UNC paths leaked in raw JSON text, parsed objects, and object keys', () => {
    const drivePayload = { diagnostics: [{ message: `failed at ${winDrivePath}` }] };
    const driveRawJson = JSON.stringify(drivePayload);
    const uncRawJson = JSON.stringify({ location: winUncPath });
    const keyPayload = { [winDrivePath]: { state: 'error' } };
    const keyRawJson = JSON.stringify(keyPayload);

    expect(() => expectNoPathLeak(drivePayload, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(driveRawJson, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(uncRawJson, winUncPath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(keyPayload, winDrivePath, { platform: 'win32' })).toThrow(/\(key\)/u);
    expect(() => expectNoPathLeak(keyRawJson, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
  });

  it('catches Windows forward-slash and drive-letter case variants', () => {
    const posixSlashes = { detail: 'path C:/Users/runner/AppData/Local/Temp/aw-home failed' };
    const lowerDrive = { detail: String.raw`path c:\Users\runner\AppData\Local\Temp\aw-home failed` };
    const lowerDrivePosixSlashes = { detail: 'path c:/Users/runner/AppData/Local/Temp/aw-home failed' };
    const uncPosixSlashes = { detail: '//fileserver/share/aw-home/config.json' };

    expect(() => expectNoPathLeak(posixSlashes, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(lowerDrive, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(lowerDrivePosixSlashes, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(uncPosixSlashes, winUncPath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
  });

  it('catches paths embedded inside nested JSON string layers', () => {
    const nestedValueJson = JSON.stringify({ path: winDrivePath, token: 'secret' });
    const cliEnvelope = {
      schemaVersion: 2,
      status: 'failed',
      diagnostics: [{ code: 'invalidArguments', message: `invalid --value-json ${nestedValueJson}` }],
    };
    const rawCliStdout = JSON.stringify(cliEnvelope);

    expect(() => expectNoPathLeak(cliEnvelope, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(cliEnvelope, nestedValueJson, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(rawCliStdout, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak(rawCliStdout, nestedValueJson, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
  });

  it('catches POSIX paths containing quotes or backslashes inside raw JSON strings', () => {
    const rawJson = JSON.stringify({ detail: `cannot read ${posixSpecialPath}` });

    expect(() => expectNoPathLeak(rawJson, posixSpecialPath, { platform: 'linux' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak({ detail: posixSpecialPath }, posixSpecialPath, { platform: 'linux' }))
      .toThrow(/leaked forbidden path/iu);
  });

  it('allows clean outputs including distinct paths sharing the same basename and keeps POSIX case/slash sensitivity', () => {
    const defaultRoot = String.raw`C:\work\project\default-demo`;
    const victimRoot = String.raw`C:\work\victim\default-demo`;

    expectNoPathLeak({ ok: false, errors: [`failed in ${defaultRoot}`] }, victimRoot, { platform: 'win32' });
    expectNoPathLeak({ path: '/tmp/Alice/workspace' }, '/tmp/alice/workspace', { platform: 'linux' });
    expectNoPathLeak({ path: '/tmp/foo/bar' }, String.raw`/tmp/foo\bar`, { platform: 'linux' });
  });

  it('inspects Error messages, handles cyclic graphs safely, and rejects empty forbidden paths', () => {
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    expectNoPathLeak(cyclic, '/tmp/clean-root', { platform: 'linux' });

    const error = new Error(`boom at ${winDrivePath}`);
    expect(() => expectNoPathLeak({ error }, winDrivePath, { platform: 'win32' })).toThrow(/leaked forbidden path/iu);
    expect(() => expectNoPathLeak({ ok: true }, '')).toThrow(/non-empty/iu);
    expect(() => expectNoPathLeak({ ok: true }, '   ')).toThrow(/non-empty/iu);
  });
});
