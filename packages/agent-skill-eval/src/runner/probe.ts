import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';
import { isReadCall } from '../drivers/events.js';
import { EvalError } from '../common.js';
import { prepareAuth, sessionEndpoint } from '../drivers/auth.js';
import { getDriver } from '../drivers/index.js';
import type { EvalAgentRef, EvalSession, EvalUserConfigV1 } from '../types.js';
import { agent, parseAgent } from '../validate.js';
import { environmentRedactor, redactor, sandbox, scrub } from './environment.js';

function preset(name: string, config?: EvalUserConfigV1): EvalAgentRef {
  const target = Object.hasOwn(config?.targets ?? {}, name) && config?.targets?.[name]?.agent;
  const judge = Object.hasOwn(config?.judges ?? {}, name) && config?.judges?.[name];
  if (target && !judge) return { ...target };
  if (judge && !target) {
    const { label, ...ref } = judge;
    return ref;
  }
  throw new EvalError('unknownPreset', 'Select one unambiguous target or judge preset, or supply driver:model.', 2);
}

// Provider diagnostics can echo the prompt, credentials, paths or arbitrary gateway content.
function diagnostic(message: string) {
  const http = message.match(/\b(4\d\d|5\d\d)\b/)?.[1];
  if (/thought_signature/i.test(message)) return 'Check gateway forwarding of thought_signature.';
  if (http) return 'HTTP ' + http + '. Check credentials, model and provider URL.';
  if (/auth|denied|credential|forbidden/i.test(message)) return 'Check authentication and model access.';
  return 'Check provider connectivity and read-tool support.';
}

export async function probeAgent(spec: string, options: {
  userConfig?: EvalUserConfigV1; acpCommand?: string[]; signal?: AbortSignal;
} = {}) {
  const ref = spec.includes(':') ? parseAgent(spec) : preset(spec, options.userConfig);
  if (options.acpCommand) ref.acpCommand = options.acpCommand;
  agent(ref);
  const start = Date.now();
  const { effectiveEndpoint } = await sessionEndpoint(ref);
  const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(options.signal ? [options.signal] : [])]);
  const secrets: string[] = [];
  const redact = redactor(secrets);
  const calls = new Set<string>();
  let session: EvalSession | undefined;
  let roundTrip = false;
  let completed = false;
  let failure: string | undefined;
  const box = await sandbox(process.cwd());
  const file = path.join(box.cwd, 'probe.txt');
  const marker = randomUUID();
  // Include directory metadata to catch temporary files removed before the turn ends.
  async function workspace() {
    const dir = await fs.lstat(box.cwd, { bigint: true });
    if (!dir.isDirectory()) return;
    const names = await readDirectoryNames(box.cwd, { osMetadata: 'include' });
    if (names.length !== 1 || names[0] !== 'probe.txt') return;
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(marker.length)) return;
    if (await fs.readFile(file, 'utf8') !== marker) return;
    return [dir.ino, dir.ctimeNs, stat.ino, stat.ctimeNs, stat.mtimeNs].join('/');
  }
  let before: string | undefined;
  try {
    await fs.writeFile(file, marker, { flag: 'wx', mode: 0o600 });
    before = await workspace();
    await prepareAuth(ref, box, secrets);
    if (box.env.HOME !== box.home) throw new EvalError('hostIsolationConflict');
    session = await getDriver(ref.driver).openSession({
      ...ref, cwd: box.cwd, env: box.env, sandbox: 'read-only', permissionMode: 'default',
      signal, scrub: redact, isolation: { ...box.isolation, disableSkills: true },
    });
    const prompt = 'Use a read-only tool to read probe.txt in this directory. Reply with only its exact contents.';
    for await (const event of session.sendTurn(prompt, { signal })) {
      if (event.type === 'tool_call') {
        if (isReadCall(event.name, event.input)) calls.add(event.callId);
        else calls.delete(event.callId);
      }
      if (event.type === 'tool_result' && calls.delete(event.callId) && !event.isError) roundTrip = true;
      if (event.type === 'turn_end') completed = event.stopReason === 'completed' && event.finalText.trim() === marker;
      if (event.type === 'diagnostic') failure = diagnostic(event.message);
    }
  } catch (error) {
    failure = error instanceof EvalError && error.code === 'hostIsolationConflict'
      ? 'Probe requires an isolated HOME. Use token authentication instead of host-shared login.'
      : diagnostic(String(error));
    completed = false;
  } finally {
    try {
      if (session && !(await session.close()).cleanupConfirmed) throw new Error('cleanup');
    } catch {
      completed = false;
      failure = 'Session cleanup could not be confirmed. Check the driver.';
    } finally {
      if (completed && (!before || await workspace().catch(() => undefined) !== before)) {
        completed = false;
        failure = 'Probe workspace changed. Check read-only tool permissions.';
      }
      await box.dispose();
    }
  }
  const ok = completed && roundTrip;
  return scrub({
    ok, driver: ref.driver, acpPreset: ref.acpPreset, model: ref.model, effort: ref.effort ?? null,
    effectiveEndpoint, toolRoundTripOk: roundTrip, durationMs: Date.now() - start,
    ...(!ok && { diagnostic: failure ?? 'No verified read-tool reply. Check model and tool permissions.' }),
  }, environmentRedactor());
}
