import type {
  CommandOptions,
  InstallCommandOptions,
  PlatformName,
  PlatformSelection,
  PlatformTarget,
  Scope,
  StatusCommandOptions,
} from '../types.js';
import { isPlatformTarget, NATIVE_PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/cli-metadata';

export interface NormalizeCommandOptionsDefaults {
  cwd?: string;
  defaultScope?: Scope;
  defaultPlatform?: PlatformSelection;
  requirePlatform?: boolean;
  missingPlatformMessage?: string;
}

export type RawCommandOptions = {
  cwd?: string;
  scope?: string;
  platform?: string;
  scriptTimeout?: string | number;
  scriptTimeoutMs?: string | number;
  yes?: boolean;
};

export type RawInstallCommandOptions = RawCommandOptions;

export type RawStatusCommandOptions = {
  cwd?: string;
  scope?: string;
  platform?: string;
  verbose?: boolean;
  json?: boolean;
};

export type RawUninstallCommandOptions = RawCommandOptions & { force?: boolean };
export type UninstallCommandOptions = CommandOptions & { force?: boolean };

export type RawCleanupCommandOptions = RawCommandOptions & {
  json?: boolean;
  force?: boolean;
};

export interface CleanupCommandOptions extends CommandOptions {
  json?: boolean;
  force: boolean;
}

export type RawReinstallCommandOptions = RawCommandOptions & {
  json?: boolean;
};

export interface ReinstallCommandOptions extends InstallCommandOptions {
  json?: boolean;
}

export const SCRIPT_TIMEOUT_MIN_MS = 1000;
export const SCRIPT_TIMEOUT_MAX_MS = 1800000;
export const SCRIPT_TIMEOUT_DEFAULT_MS = 300000;

function renderUnsupportedValue(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

export function parseScopeValue(scope: unknown): Scope {
  if (scope === 'project' || scope === 'user') {
    return scope;
  }

  throw new Error(`Unsupported scope "${renderUnsupportedValue(scope)}".`);
}

export function parseContextValue(context: unknown): Scope {
  if (context === 'project' || context === 'user') return context;
  throw new Error(`Unsupported context "${renderUnsupportedValue(context)}". Expected user or project.`);
}

export function parsePlatformTargetValue(platform: unknown): PlatformTarget {
  if (isPlatformTarget(platform)) return platform;
  throw new Error(`Unsupported platform target "${renderUnsupportedValue(platform)}".`);
}

export function parsePlatformValue(platform: unknown): PlatformSelection {
  if (platform === 'both' || isPlatformTarget(platform) && platform !== 'generic') {
    return platform;
  }

  throw new Error(
    `Unsupported platform "${renderUnsupportedValue(platform)}". Expected one of: ${NATIVE_PLATFORM_TARGETS.join(', ')}, both.`,
  );
}

export function parseScriptTimeoutMs(value: unknown): number {
  const rendered = renderUnsupportedValue(value);
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;

  if (!Number.isInteger(parsed)) {
    throw new Error(
      `Unsupported script timeout "${rendered}". Expected an integer between ${SCRIPT_TIMEOUT_MIN_MS} and ${SCRIPT_TIMEOUT_MAX_MS} milliseconds.`,
    );
  }
  if (parsed < SCRIPT_TIMEOUT_MIN_MS || parsed > SCRIPT_TIMEOUT_MAX_MS) {
    throw new Error(
      `Unsupported script timeout "${rendered}". Expected a value between ${SCRIPT_TIMEOUT_MIN_MS} and ${SCRIPT_TIMEOUT_MAX_MS} milliseconds.`,
    );
  }

  return parsed;
}

export function resolveScriptTimeoutMs(
  raw: Pick<RawCommandOptions, 'scriptTimeout' | 'scriptTimeoutMs'>,
): number | undefined {
  const value = raw.scriptTimeoutMs ?? raw.scriptTimeout;
  return value === undefined ? undefined : parseScriptTimeoutMs(value);
}

function resolveCwd(rawCwd: string | undefined, defaultCwd: string | undefined): string {
  return rawCwd ?? defaultCwd ?? process.cwd();
}

export function normalizeCommandOptions(
  raw: RawCommandOptions = {},
  defaults: NormalizeCommandOptionsDefaults = {},
): CommandOptions {
  const scriptTimeoutMs = resolveScriptTimeoutMs(raw);
  const platformInput = raw.platform ?? defaults.defaultPlatform;
  if (platformInput === undefined && defaults.requirePlatform) {
    throw new Error(
      defaults.missingPlatformMessage ?? '命令需要显式指定 `--platform codex|claude|both`。',
    );
  }
  return {
    cwd: resolveCwd(raw.cwd, defaults.cwd),
    scope: parseScopeValue(raw.scope ?? defaults.defaultScope ?? 'user'),
    platform: parsePlatformValue(platformInput ?? 'both'),
    ...(scriptTimeoutMs === undefined ? {} : { scriptTimeoutMs }),
    ...(raw.yes === true ? { yes: true } : {}),
  };
}

export function normalizeInstallCommandOptions(
  raw: RawInstallCommandOptions = {},
  defaults: NormalizeCommandOptionsDefaults = {},
): InstallCommandOptions {
  return normalizeCommandOptions(raw, {
    defaultScope: 'user',
    requirePlatform: true,
    missingPlatformMessage: 'install 命令需要显式指定 `--platform codex|claude|both`。',
    ...defaults,
  });
}

function parseStatusPlatformFilter(platform: unknown): PlatformName | 'both' {
  if (platform === undefined) {
    return 'both';
  }

  return parsePlatformValue(platform);
}

export function normalizeStatusCommandOptions(
  raw: RawStatusCommandOptions = {},
  defaults: { cwd?: string } = {},
): StatusCommandOptions {
  const scope = raw.scope === undefined ? undefined : parseScopeValue(raw.scope);
  const platform = parseStatusPlatformFilter(raw.platform);
  return {
    cwd: resolveCwd(raw.cwd, defaults.cwd),
    ...(scope === undefined ? {} : { scope }),
    ...(platform === undefined ? {} : { platform }),
    verbose: raw.verbose,
    json: raw.json,
  };
}

export function normalizeUninstallCommandOptions(
  raw: RawUninstallCommandOptions = {},
  defaults: NormalizeCommandOptionsDefaults = {},
): UninstallCommandOptions {
  const supported: RawCommandOptions = {
    cwd: raw.cwd,
    scope: raw.scope,
    platform: raw.platform,
    yes: raw.yes,
  };
  return {
    ...normalizeCommandOptions(supported, {
      defaultScope: 'user',
      requirePlatform: true,
      missingPlatformMessage: 'uninstall 命令需要显式指定 `--platform codex|claude|both`。',
      ...defaults,
    }),
    ...(raw.force === true ? { force: true } : {}),
  };
}

export function normalizeCleanupCommandOptions(
  raw: RawCleanupCommandOptions = {},
  defaults: NormalizeCommandOptionsDefaults = {},
): CleanupCommandOptions {
  if (raw.scope === undefined) {
    throw new Error('cleanup 命令需要显式指定 `--scope project|user`。');
  }
  const supported: RawCommandOptions = {
    cwd: raw.cwd,
    scope: raw.scope,
    platform: raw.platform,
    yes: raw.yes,
  };
  const normalized = {
    ...normalizeCommandOptions(supported, {
      defaultScope: 'user',
      requirePlatform: true,
      missingPlatformMessage: 'cleanup 命令需要显式指定 `--platform codex|claude|both`。',
      ...defaults,
    }),
    json: raw.json === true,
    force: raw.force === true,
  } satisfies CleanupCommandOptions;

  return normalized;
}

export function normalizeReinstallCommandOptions(
  raw: RawReinstallCommandOptions = {},
  defaults: NormalizeCommandOptionsDefaults = {},
): ReinstallCommandOptions {
  return {
    ...normalizeInstallCommandOptions(raw, {
      defaultScope: 'user',
      requirePlatform: true,
      missingPlatformMessage: 'reinstall 命令需要显式指定 `--platform codex|claude|both`。',
      ...defaults,
    }),
    json: raw.json === true,
  } satisfies ReinstallCommandOptions;
}
