import type { EvalAgentRef, JudgeSafetyLevel } from '../types.js';
import { resolveAcpPreset } from '../validate.js';

export interface DriverCapabilityProfile {
  readonly explicitCompaction: 'native' | 'unsupported';
  readonly explicitSkillInjection: 'native-prefix' | 'unsupported';
  readonly explicitSkillPrefix?: string;
  readonly instructionsInjection: 'native' | 'unsupported';
  readonly judgeSafety: Exclude<JudgeSafetyLevel, 'none'>;
  readonly readonlyFsEnforced: 'enforced' | 'none';
  // Static discovery support. Other ACP servers may advertise a model selector at runtime.
  readonly supportsPerModelEffort: boolean;
}

const native = {
  explicitCompaction: 'native',
  explicitSkillInjection: 'native-prefix', instructionsInjection: 'native',
  judgeSafety: 'zero-tool-enforced', readonlyFsEnforced: 'none', supportsPerModelEffort: true,
} as const;
const acp = {
  explicitCompaction: 'unsupported',
  judgeSafety: 'advisory', readonlyFsEnforced: 'none',
} as const;

export function getDriverCapabilities(ref: Pick<EvalAgentRef, 'driver' | 'acpPreset'>): DriverCapabilityProfile {
  switch (ref.driver) {
    case 'codex':
      return { ...native, explicitSkillPrefix: '$', judgeSafety: 'os-readonly-enforced', readonlyFsEnforced: 'enforced' };
    case 'pi':
      return { ...native, explicitSkillPrefix: '/skill:', supportsPerModelEffort: false };
    case 'claude':
      return { ...native, explicitSkillPrefix: '/' };
    case 'acp':
      return resolveAcpPreset(ref) === 'agy'
        ? { ...native, ...acp, explicitSkillPrefix: '/' }
        : { ...acp, explicitSkillInjection: 'unsupported', instructionsInjection: 'unsupported', supportsPerModelEffort: false };
  }
}
