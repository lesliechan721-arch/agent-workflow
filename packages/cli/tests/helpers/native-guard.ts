import path from 'node:path';
import { setPlatformDiscoveryOverridesForTests } from '../../src/platforms/discovery.js';
import { setCodexDiscoveryOverridesForTests } from '../../src/utils/codex-executable-discovery.js';

import {
  execFileNativeCliRunner,
  type NativeCliInvocation,
  type NativeCliRunner,
  setNativeCliRunnerOverrideForTests,
} from '../../src/utils/native-cli.js';

const DEFAULT_VERSION_OUTPUTS: Record<string, string> = {
  codex: 'codex-cli 0.155.0',
  claude: '2.1.292 (Claude Code)',
};

function normalizeCommandName(command: string): string {
  const baseName = path.basename(command).toLowerCase();
  return baseName.replace(/\.(cmd|exe)$/u, '');
}

function renderEnvSummary(env: NodeJS.ProcessEnv | undefined): string {
  if (!env) {
    return '<undefined>';
  }

  const entries = [
    ['AW_HOME', env.AW_HOME],
    ['AW_CODEX_HOME', env.AW_CODEX_HOME],
    ['CODEX_HOME', env.CODEX_HOME],
    ['AW_CLAUDE_HOME', env.AW_CLAUDE_HOME],
    ['HOME', env.HOME],
    ['USERPROFILE', env.USERPROFILE],
    ['PATH', env.PATH],
  ].filter(([, value]) => typeof value === 'string' && value.trim() !== '');

  if (entries.length === 0) {
    return '<empty>';
  }

  return entries
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(', ');
}

function renderArgs(args: string[]): string {
  return JSON.stringify(args);
}

function isVersionProbeInvocation(invocation: NativeCliInvocation): boolean {
  return invocation.args.length === 1 && invocation.args[0] === '--version';
}

export class TestNativeCliGuardError extends Error {
  readonly invocation: NativeCliInvocation;
  readonly cwdSource: string;
  readonly envSource: string;

  constructor(options: {
    invocation: NativeCliInvocation;
    cwdSource: string;
    envSource: string;
  }) {
    super([
      `测试默认禁止真实 native CLI 调用：${options.invocation.command} ${options.invocation.args.join(' ')}`.trim(),
      `command: ${options.invocation.command}`,
      `args: ${renderArgs(options.invocation.args)}`,
      `cwd: ${JSON.stringify(options.invocation.cwd ?? '<undefined>')}`,
      `cwd 来源: ${options.cwdSource}`,
      `env 来源: ${options.envSource}`,
      `env 摘要: ${renderEnvSummary(options.invocation.env)}`,
      '请显式注入 fake native runner，例如传入 `nativeCliRunner`，或通过自定义 adapters factory 构造 adapter。',
    ].join('\n'));
    this.name = 'TestNativeCliGuardError';
    this.invocation = options.invocation;
    this.cwdSource = options.cwdSource;
    this.envSource = options.envSource;
  }
}

export function createTestNativeCliGuard(options: {
  cwdSource?: string;
  envSource?: string;
  fallbackRunner?: NativeCliRunner;
} = {}): NativeCliRunner {
  const fallbackRunner = options.fallbackRunner ?? execFileNativeCliRunner;
  const cwdSource = options.cwdSource ?? 'nativeCli invocation.cwd';
  const envSource = options.envSource ?? 'nativeCli invocation.env';

  return async (invocation) => {
    const commandName = normalizeCommandName(invocation.command);
    const versionOutput = DEFAULT_VERSION_OUTPUTS[invocation.agentKind ?? commandName];
    if (isVersionProbeInvocation(invocation) && typeof versionOutput === 'string') {
      return { exitCode: 0, stdout: versionOutput, stderr: '' };
    }

    // Catalog fixtures need Git and tar. A client may resolve to
    // an arbitrary binary or `node cli.js`, so a client-name denylist leaks.
    if (invocation.agentKind === undefined && ['git', 'tar'].includes(commandName)) {
      return fallbackRunner(invocation);
    }

    throw new TestNativeCliGuardError({ invocation, cwdSource, envSource });
  };
}

export function installSourceTestNativeGuards(): void {
  setPlatformDiscoveryOverridesForTests({
    macApplicationsDirectories: [],
    windowsApplicationsDirectories: [],
    linuxDesktopDirectories: [],
  });
  setCodexDiscoveryOverridesForTests({
    macApplicationsDirectories: [],
    queryRunner: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
  });
  setNativeCliRunnerOverrideForTests(createTestNativeCliGuard({
    cwdSource: 'runNativeCli()/createCommandExecutionContext() invocation.cwd',
    envSource: 'runNativeCli()/createCommandExecutionContext() invocation.env',
  }));
}

export function resetSourceTestNativeGuards(): void {
  setPlatformDiscoveryOverridesForTests(undefined);
  setCodexDiscoveryOverridesForTests(undefined);
  setNativeCliRunnerOverrideForTests(null);
}
