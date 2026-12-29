import fs from 'node:fs/promises';
import path from 'node:path';
import { probeModels, unavailable } from './models.js';
import { resolveAcpPreset, validateModelOptions } from '../validate.js';
import { sandbox } from '../runner/environment.js';
import { ensure, envValue, EvalError } from '../common.js';
import { CONFIGURED_ACP_PRESETS, type EvalAgentRef, type EvalDriver, type EvalDriverId } from '../types.js';
import { getDriverCapabilities } from './capabilities.js';
import { credentialState, inspectIsolation, sessionEndpoint } from './auth.js';
import { execute } from './process.js';
import { nativeSession } from './native.js';
import { acpCommands, acpSession } from './acp.js';

export const builtinDrivers: readonly EvalAgentRef[] = [
  { driver: 'codex' }, { driver: 'pi' }, { driver: 'claude' },
  ...CONFIGURED_ACP_PRESETS.map((acpPreset): EvalAgentRef => ({ driver: 'acp', acpPreset })),
];

export function judgeCapabilities(id: EvalDriverId) {
  const { judgeSafety, readonlyFsEnforced } = getDriverCapabilities({ driver: id });
  return { judgeSafety, readonlyFsEnforced };
}

async function executable(name: string, cwd: string, env: NodeJS.ProcessEnv) {
  const dirs =
    path.basename(name) === name
      ? (envValue(env, 'PATH') ?? '').split(path.delimiter).filter(Boolean)
      : [cwd];
  const extensions =
    process.platform === 'win32' ? ['', ...(envValue(env, 'PATHEXT') ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const file = path.resolve(cwd, dir, name + ext);
      try {
        await fs.access(file, fs.constants.X_OK);
        if ((await fs.stat(file)).isFile()) return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

export async function driverVersion(
  ref: EvalAgentRef,
  runDir: string,
  host: NodeJS.ProcessEnv,
): Promise<string | null> {
  const preset = ref.driver === 'acp' ? resolveAcpPreset(ref) : undefined;
  if (preset === 'custom') return null;
  const box = await sandbox(runDir, host);
  try {
    const result = await execute(
      [preset ? acpCommands[preset][0] : ref.driver, '--version'],
      { cwd: box.cwd, env: box.env },
      5000,
    );
    if (result.exitCode !== 0) return null;
    return result.stdout.trim().split(/\r?\n/)[0]?.slice(0, 160) || null;
  } catch {
    return null;
  } finally {
    await box.dispose();
  }
}

export function getDriver(id: EvalDriverId): EvalDriver {
  ensure(['codex', 'pi', 'claude', 'acp'].includes(id), 'driver');
  return {
    id,
    async inspect(options) {
      validateModelOptions(options);
      const { env, cwd, model, effort } = options;
      const acpPreset = id === 'acp' ? resolveAcpPreset(options) : undefined;
      const command = acpPreset === 'custom' ? options.acpCommand?.[0] : acpPreset ? acpCommands[acpPreset][0] : id;
      const available = !!command && (await executable(command, cwd, env));
      const acpCommand = options.acpCommand?.slice();
      if (acpCommand?.length && path.basename(acpCommand[0]) !== acpCommand[0])
        acpCommand[0] = path.resolve(cwd, acpCommand[0]);
      const ref = { driver: id, acpPreset, acpCommand, model, effort };
      const { judgeSafety, readonlyFsEnforced, explicitSkillInjection, instructionsInjection, explicitCompaction } = getDriverCapabilities(ref);
      const state = await credentialState(ref, env);
      const version = available ? await driverVersion(ref, path.resolve('.aw-eval-inspect'), env) : null;
      const discovery = !options.models
        ? {}
        : !available
          ? unavailable('Driver executable unavailable.')
          : state === 'missing'
            ? unavailable('No local credentials found.')
            : await probeModels(ref, env, options.timeoutMs, options.signal);
      return {
        driver: id,
        available,
        version,
        ...(acpPreset ? { acpPreset } : {}),
        judgeSafety, readonlyFsEnforced, explicitSkillInjection, instructionsInjection, explicitCompaction,
        ...(model && { requestedModel: model }),
        ...(id !== 'pi' || model ? { effectiveEndpoint: (await sessionEndpoint(ref, env)).effectiveEndpoint } : {}),
        credentialState: state,
        ...discovery,
      };
    },
    inspectHostIsolation: (options) => inspectIsolation(id, options.env, options.targetSkills, options),
    async openSession(request) {
      if (
        (request.toolPolicy === 'zero-tool' || request.toolPolicy === 'acp-deny-all') &&
        request.extraArgs?.length
      )
        throw new EvalError('judgeSafetyInsufficient', 'Remove arbitrary judge arguments.');
      if (id === 'acp') {
        validateModelOptions(request);
        return acpSession(request);
      }
      return nativeSession(id, request);
    },
  };
}
