import { ensure, EvalError } from '../common.js';
import type { EvalDriver, EvalDriverId } from '../types.js';
import { inspectIsolation } from './auth.js';
import { execute } from './process.js';
import { nativeSession } from './native.js';
import { acpSession } from './acp.js';

export function getDriver(id: EvalDriverId): EvalDriver {
  ensure(['codex', 'pi', 'claude', 'acp'].includes(id), 'driver');
  return {
    id,
    async inspect(options) {
      const command = id === 'acp' ? (options.acpCommand ?? ['agy']) : [id];
      try {
        const result = await execute(
          [...command, '--version'],
          { cwd: options.cwd, env: options.env },
          options.timeoutMs ?? 5000,
        );
        return {
          driver: id,
          available: result.exitCode === 0,
          version: result.stdout.trim().split('\n')[0]?.slice(0, 160) || null,
        };
      } catch {
        return { driver: id, available: false, version: null };
      }
    },
    inspectHostIsolation: (options) => inspectIsolation(id, options.env, options.targetSkills),
    async openSession(request) {
      if (
        (request.toolPolicy === 'zero-tool' || request.toolPolicy === 'acp-deny-all') &&
        request.extraArgs?.length
      )
        throw new EvalError('judgeSafetyInsufficient', 'Remove arbitrary judge arguments.');
      if (id === 'acp') {
        ensure(!request.acpPreset || ['agy', 'custom'].includes(request.acpPreset), 'ACP preset');
        ensure(request.acpPreset !== 'custom' || request.acpCommand?.length, 'custom ACP command');
        return acpSession(request);
      }
      return nativeSession(id, request);
    },
  };
}
