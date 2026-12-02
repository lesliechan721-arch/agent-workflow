import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import { PLATFORM_TARGETS, type PlatformTarget } from '@lesliechan721/aw-plugin-core';
import { tryParseStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';
import { DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS, MINIMUM_AGENT_VERSIONS } from '../constants.js';
import { discoverCodexExecutables, rethrowFatalError } from '../utils/codex-executable-discovery.js';
import { extractStrictSemVerTokenFromVersionOutput } from '../utils/agent-version.js';
import { compareStrictSemVer } from '../utils/manifest.js';
import { NativeCliError, runNativeCli, type NativeCliCleanupAuditPolicy, type NativeCliInvocation, type NativeCliRunner } from '../utils/native-cli.js';
import { getCodexHome, getClaudeHome, readEnvironmentValue, resolveUserHome } from '../utils/state-paths.js';
import { canRetryReadOnlyProbeTimeout, resolveReadOnlyProbeBudget } from './read-only-retry-policy.js';
import { resolveWindowsNpmCommand } from '../utils/windows-npm-shim.js';
import { assertTestReadablePath } from '../utils/test-path-fence.js';
import type { Diagnostic } from '../output/public-result.js';

export type { Diagnostic } from '../output/public-result.js';
export type Availability = 'available' | 'missing' | 'unsupported' | 'unknown' | 'notApplicable';
export type HostEntry =
  | { kind: 'cli'; executable: string; configRoot: string }
  | { kind: 'directory'; configRoot: string }
  | { kind: 'generic'; root: string };
export interface ProductInstallation {
  id: string;
  product: 'cli' | 'app' | 'generic';
  version: string | null;
  availability: Availability;
  reasonCodes: string[];
  entry: HostEntry | null;
  /** In-process discovery evidence for the narrowly qualified native agy commands. */
  nativeAuditImage?: readonly string[];
}
export interface DiscoveryResult {
  platform: PlatformTarget;
  availability: Availability;
  installations: ProductInstallation[];
  diagnostics: Diagnostic[];
}
/** Prefer the CLI product for native management, preserving discovery order within each product. */
export function selectNativeProduct(products: readonly ProductInstallation[]): ProductInstallation | undefined {
  const usable = (product: ProductInstallation): boolean => product.availability === 'available' && product.entry?.kind === 'cli';
  return products.find((product) => product.product === 'cli' && usable(product)) ?? products.find(usable);
}
const SHARED_NATIVE_PROBE_PLATFORMS: readonly NodeJS.Platform[] = [];
export const supportsSharedNativeProbe = SHARED_NATIVE_PROBE_PLATFORMS.includes(process.platform);
export interface PlacementProbeGroup {
  scope: 'user' | 'project';
  probes: Map<string, { runner: ReadContext['runner']; signal: ReadContext['signal']; result: Promise<string | null> }>;
}
export interface ReadContext {
  /** Additional read-only evidence only for a confirmed Catalog retirement. */
  confirmedCatalogRetirement?: true;
  /** Original invocation directory, when a scoped operation runs from its project root. */
  invocationCwd?: string;
  /** Lent only to initial resolutions of a single placement group, before rendering. */
  placementProbeGroup?: PlacementProbeGroup;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  signal?: AbortSignal;
  /** Replaces only external process probes, including OS identity queries. */
  runner?: NativeCliRunner;
  /** Read-only operation snapshot only. Do not reuse across writes or commands. */
  discoveryCache?: Map<string, Array<{ runner?: NativeCliRunner; signal?: AbortSignal; result: Promise<DiscoveryResult> }>>;
  codexObservationSession?: import('../utils/codex-native-observation.js').CodexNativeObservationSession;
  /** Ordinary observations in one read-only phase. Never pass into independent checks or writes. */
  nativeQuerySession?: import('./inspection-query.js').NativeQuerySession;
  /** Explicit status observation may start a supported native app-server or private local server. */
  observeNative?: boolean;
  /** Isolated filesystem boundary for App discovery tests. */
  macApplicationsDirectories?: readonly string[];
  windowsApplicationsDirectories?: readonly string[];
  linuxDesktopDirectories?: readonly string[];
}
export interface TargetAvailabilityView extends DiscoveryResult {
  id: PlatformTarget;
  displayName: string;
  selected: boolean;
  recovery: string[];
}
export const TARGET_DISPLAY_NAMES = {
  codex: 'Codex', claude: 'Claude Code', cursor: 'Cursor', antigravity: 'Antigravity',
  opencode: 'OpenCode', pi: 'Pi', copilot: 'GitHub Copilot CLI',
  grok: 'Grok Build', generic: 'Generic',
} as const satisfies Record<PlatformTarget, string>;
const cliProfiles = {
  claude: { names: ['claude'], minimum: MINIMUM_AGENT_VERSIONS.claude, identity: /Claude Code/iu, packageName: '@anthropic-ai/claude-code' },
  cursor: { names: ['cursor-agent', 'agent'], minimum: '2026.11.05-86047df', identity: /Cursor(?: Agent)?/iu },
  antigravity: { names: ['agy'], minimum: '1.3.4', identity: /(?:Antigravity|\bagy\b)/iu },
  opencode: { names: ['opencode'], minimum: '2.0.0', identity: /\bopencode\b/iu, packageName: 'opencode-ai' },
  pi: { names: ['pi'], minimum: '1.0.0',
    identity: /(?:pi coding agent|pi-coding-agent)|^pi - AI coding assistant with read, bash, edit, write tools\r?$/imu,
    packageName: '@earendil-works/pi-coding-agent' },
  copilot: { names: ['copilot'], minimum: '1.0.95', identity: /(?:GitHub Copilot|Copilot CLI)/iu, packageName: '@github/copilot' },
  grok: { names: ['grok'], identity: /\bgrok\b/iu, packageName: '@xai-official/grok' },
} as const;
/** The same interface minimum applies to discovery and ordinary capability use. */
export function platformVersionSupported(platform: PlatformTarget, version: string | null): boolean {
  if (platform === 'generic') return true;
  if (platform === 'cursor') return version !== null && /^\d{4}\.\d{2}\.\d{2}-[a-z0-9]+$/u.test(version)
    && version >= cliProfiles.cursor.minimum;
  // Grok is gated by its native management interface, not a numeric minimum.
  if (platform === 'grok') return version === null || tryParseStrictSemVer(version) !== null;
  if (!version || !tryParseStrictSemVer(version)) return false;
  const minimum = platform === 'codex' ? MINIMUM_AGENT_VERSIONS.codex : cliProfiles[platform].minimum;
  return compareStrictSemVer(version, minimum) >= 0;
}
const MAX_PROBE_OUTPUT_BYTES = 1024 * 1024;

function diagnostic(platform: PlatformTarget, code: string, message: string): Diagnostic {
  return { code, severity: 'warning', message, subject: { target: platform } };
}
function productId(platform: PlatformTarget, product: ProductInstallation['product'], entry: HostEntry | null, fallback = ''): string {
  return JSON.stringify([platform, product, entry?.kind === 'cli' ? entry.executable : '',
    entry?.kind === 'generic' ? entry.root : entry?.configRoot ?? fallback]);
}
function installation(platform: PlatformTarget, product: ProductInstallation['product'], entry: HostEntry | null,
  availability: Availability, version: string | null, reasonCodes: string[], fallback?: string): ProductInstallation {
  return { id: productId(platform, product, entry, fallback), product, version, availability, reasonCodes, entry };
}
export function resolvePlatformConfigRoot(platform: PlatformTarget, ctx: ReadContext): string {
  const env = ctx.env ?? process.env;
  const home = resolveUserHome(env, ctx.platform ?? process.platform);
  if (platform === 'codex') return getCodexHome(env, ctx.platform);
  if (platform === 'claude') return getClaudeHome(env, ctx.platform);
  if (platform === 'grok') {
    const root = readEnvironmentValue(env, 'GROK_HOME', ctx.platform) ?? path.join(home, '.grok');
    if (!path.isAbsolute(root) || root.includes('\0')) throw new Error('clientConfigRootInvalid');
    return root;
  }
  if (platform === 'copilot') {
    const root = readEnvironmentValue(env, 'COPILOT_HOME', ctx.platform) ?? path.join(home, '.copilot');
    if (!path.isAbsolute(root) || root.includes('\0')) throw new Error('clientConfigRootInvalid');
    return root;
  }
  if (platform === 'pi') {
    // Pi 1.5 getAgentDir/normalizePath: use only the official override. Relative
    // paths have the same meaning as in the Native invocation's exact cwd.
    const windows = (ctx.platform ?? process.platform) === 'win32';
    const paths = windows ? path.win32 : path.posix;
    let root = readEnvironmentValue(env, 'PI_CODING_AGENT_DIR', ctx.platform) || paths.join(home, '.pi', 'agent');
    if (windows && root.startsWith('/') && !root.startsWith('//') && !root.includes('\\')) {
      const drive = root.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/iu);
      if (drive) root = `${drive[1]!.toUpperCase()}:\\${(drive[2] ?? '').replaceAll('/', '\\')}`;
    }
    if (root === '~') root = home;
    else if (root.startsWith('~/') || windows && root.startsWith('~\\')) root = paths.join(home, root.slice(2));
    if (root.startsWith('file://')) root = fileURLToPath(root, { windows });
    if (root.includes('\0')) throw new Error('clientConfigRootInvalid');
    return paths.resolve(ctx.cwd, root);
  }
  if (platform === 'generic') return path.join(home, '.agents', 'skills');
  if (platform === 'opencode') {
    const root = readEnvironmentValue(env, 'XDG_CONFIG_HOME', ctx.platform) ?? path.join(home, '.config');
    if (!path.isAbsolute(root) || root.includes('\0')) throw new Error('clientConfigRootInvalid');
    return path.join(root, 'opencode');
  }
  return path.join(home, platform === 'antigravity' ? '.gemini/config' : `.${platform}`);
}
async function probe(ctx: ReadContext, command: string, args: string[],
  timeoutMs = DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS, cleanupAudit: NativeCliCleanupAuditPolicy = 'always'): Promise<string> {
  ctx.signal?.throwIfAborted();
  const result = await runNativeCli({ command, args, cwd: ctx.cwd, env: ctx.env,
    signal: ctx.signal, timeoutMs, cleanupAudit }, ctx.runner);
  if (result.exitCode !== 0 || Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > MAX_PROBE_OUTPUT_BYTES) {
    throw new Error('probeFailed');
  }
  return `${result.stdout}\n${result.stderr}`;
}
/** Script launchers can select another program without changing their own file. */
async function nativeImageIdentity(command: string, os: NodeJS.Platform): Promise<string[] | undefined> {
  if (!path.isAbsolute(command)) return undefined;
  const real = await fs.realpath(command);
  if (os !== 'win32') await fs.access(real, constants.X_OK);
  const file = await open(real, 'r');
  try {
    const header = Buffer.alloc(4);
    const [{ bytesRead }, stat] = await Promise.all([file.read(header, 0, 4, 0), file.stat({ bigint: true })]);
    // PE, ELF and Mach-O (including universal binaries).
    const known = os === 'win32' ? header.readUInt16BE() === 0x4d5a
      : os === 'linux' ? header.readUInt32BE() === 0x7f454c46
      : ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(header.toString('hex'));
    if (bytesRead !== 4 || !stat.isFile() || !known) return undefined;
    return [real, stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs, stat.mode].map(String);
  } finally { await file.close(); }
}

/** Only canonical POSIX agy images qualify, and an unreadable image is not trusted. */
async function agyNativeAuditImage(command: string, ctx: ReadContext): Promise<string[] | undefined> {
  const host = ctx.platform ?? process.platform;
  if ((host !== 'darwin' && host !== 'linux') || path.basename(command) !== 'agy') return undefined;
  try {
    const image = await nativeImageIdentity(command, host);
    return image?.[0] === command ? image : undefined;
  } catch (error) {
    rethrowFatalError(error);
    ctx.signal?.throwIfAborted();
    return undefined;
  }
}

function sameNativeImage(before: readonly string[] | undefined, after: readonly string[] | undefined): boolean {
  return before !== undefined && after !== undefined && before.length === after.length
    && before.every((value, index) => value === after[index]);
}

function agyAuditCommand(args: readonly string[]): boolean {
  return args.length === 3 && args[0] === 'plugin' && (
    args[1] === 'list' && args[2] === '--json'
    || args[1] === 'install' && path.isAbsolute(args[2]!)
    || args[1] === 'enable' && !!args[2] && !args[2].startsWith('-'));
}

async function placementVersion(ctx: ReadContext, platform: PlatformTarget, product: ProductInstallation,
  command: string, args: string[], read: () => Promise<string | null>): Promise<string | null> {
  const group = ctx.placementProbeGroup;
  // The complete version/identity decision is the shareable result. A Node
  // entry or shim retains its independent probe until its final target is known.
  if (!group || args.length !== 1 || args[0] !== '--version'
    || !['claude', 'pi', 'antigravity', 'codex'].includes(platform)) return read();
  const host = ctx.platform ?? process.platform;
  let image: string[] | undefined;
  try { image = await nativeImageIdentity(command, host); }
  catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); }
  if (!image) return read();
  ctx.signal?.throwIfAborted();
  const key = JSON.stringify([platform, product.id, image, command, args, group.scope, ctx.cwd,
    Object.entries(ctx.env ?? process.env).sort(([a], [b]) => a.localeCompare(b)), host,
    ctx.arch ?? process.arch, DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS]);
  const previous = group.probes.get(key);
  if (previous && previous.runner === ctx.runner && previous.signal === ctx.signal) {
    let version: string | null = null;
    try { version = await previous.result; }
    catch (error) { rethrowFatalError(error); }
    ctx.signal?.throwIfAborted();
    if (version && platformVersionSupported(platform, version)) return version;
  }
  const entry = { runner: ctx.runner, signal: ctx.signal, result: read() };
  group.probes.set(key, entry);
  try {
    const version = await entry.result;
    ctx.signal?.throwIfAborted();
    if (!platformVersionSupported(platform, version) && group.probes.get(key) === entry) group.probes.delete(key);
    return version;
  } catch (error) {
    if (group.probes.get(key) === entry) group.probes.delete(key);
    throw error;
  }
}
async function present(file: string): Promise<boolean> {
  try { return (await fs.stat(file)).isFile(); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}
async function cliPaths(names: readonly string[], ctx: ReadContext): Promise<{ paths: string[]; incomplete: boolean }> {
  const os = ctx.platform ?? process.platform;
  const env = ctx.env ?? process.env;
  const pathValue = readEnvironmentValue(env, 'PATH', os);
  if (pathValue === undefined) return { paths: [], incomplete: false };
  const directories = pathValue.split(os === 'win32' ? ';' : ':');
  const extensions = os === 'win32' ? ['.exe', '.com', '.cmd', '.bat', ''] : [''];
  const result: string[] = [];
  let incomplete = false;
  for (const directory of directories) for (const name of names) {
    for (const extension of extensions) {
      const file = path.resolve(ctx.cwd, directory.replace(/^"|"$/gu, ''), name + extension);
      try {
        if (!await present(file)) continue;
        if (os !== 'win32') await fs.access(file, constants.X_OK);
        result.push(await fs.realpath(file));
        break;
      } catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); incomplete = true; }
    }
  }
  return { paths: [...new Set(result)], incomplete };
}
export async function installationInvocation(product: ProductInstallation, ctx: ReadContext,
  args: string[]): Promise<NativeCliInvocation> {
  if (product.entry?.kind !== 'cli') throw new Error('clientEntryUnavailable');
  const executable = product.entry.executable;
  if (executable.endsWith('.js')) return { command: process.execPath, args: [executable, ...args], cwd: ctx.cwd, env: ctx.env, signal: ctx.signal, cleanupAudit: 'always' };
  const commandName = path.basename(executable).replace(/\.(?:cmd|exe|com|bat)$/iu, '');
  const profile = Object.values(cliProfiles).find((candidate) => candidate.names.some((name) => name === commandName));
  if ((ctx.platform ?? process.platform) === 'win32' && profile && 'packageName' in profile) {
    const resolved = await resolveWindowsNpmCommand({ command: executable, packageName: profile.packageName,
      binName: profile.names[0], cwd: ctx.cwd, env: ctx.env });
    return { command: resolved.command, args: [...resolved.argsPrefix, ...args], cwd: ctx.cwd, env: ctx.env, signal: ctx.signal, cleanupAudit: 'always' };
  }
  if (/\.(?:cmd|bat)$/iu.test(executable)) throw new Error('clientLauncherUnsupported');
  if (commandName === 'agy' || product.id === productId('antigravity', product.product, product.entry)) {
    const trusted = product.availability === 'available' && product.nativeAuditImage && agyAuditCommand(args)
      && sameNativeImage(product.nativeAuditImage, await agyNativeAuditImage(executable, ctx));
    return { command: executable, args, cwd: ctx.cwd, env: ctx.env, signal: ctx.signal,
      cleanupAudit: trusted ? 'on-failure' : 'always' };
  }
  return { command: executable, args, cwd: ctx.cwd, env: ctx.env, signal: ctx.signal,
    ...(product.availability !== 'available' ? { cleanupAudit: 'always' as const } : {}) };
}

/** Metadata binds the declared version and npm bin to this JS entry; native probes remain required. */
async function isPinnedPiEntry(ctx: ReadContext, invocation: NativeCliInvocation, version: string): Promise<boolean> {
  const entry = invocation.command === process.execPath ? invocation.args[0] : undefined;
  const requiredBin = 'dist/bundle/cli.js';
  if (version !== '1.5.0' || !entry || !path.isAbsolute(entry) || !entry.endsWith('.js')) return false;
  try {
    const actualEntry = await fs.realpath(entry);
    const levels = requiredBin.split('/').length;
    let root = path.dirname(actualEntry);
    for (let depth = 0; depth < levels; depth += 1, root = path.dirname(root)) {
      const file = await containedFile(root, path.join(root, 'package.json'));
      if (!file) continue;
      const metadata: unknown = JSON.parse(await smallText(file));
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
      const pkg = metadata as { name?: unknown; version?: unknown; bin?: unknown };
      if (pkg.name !== cliProfiles.pi.packageName || pkg.version !== version
        || !pkg.bin || typeof pkg.bin !== 'object' || Array.isArray(pkg.bin)) return false;
      const bin = (pkg.bin as Record<string, unknown>).pi;
      if (typeof bin !== 'string' || bin.replace(/^\.\//u, '').replaceAll('\\', '/') !== requiredBin) return false;
      return await containedFile(root, path.join(root, requiredBin)) === actualEntry;
    }
  } catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); }
  return false;
}

function grokManagementInterfaceConfirmed(help: string, listHelp: string): boolean {
  // Grok's formatted help lists commands and flags on their own rows. A
  // reference to --json in an option description does not declare that flag.
  const commandNames = /^Commands:[ \t]*\r?$/mu.test(help)
    ? Array.from(help.matchAll(/^[ \t]+([a-z][\w-]*)(?=[ \t]|\r?$)/gmu), (match) => match[1])
    : help.split(/[\s,[\]|]+/u);
  const hasJson = /^Options:[ \t]*\r?$/mu.test(listHelp)
    ? /^[ \t]+(?:-\w,[ \t]+)?--json(?=[ \t]|\r?$)/mu.test(listHelp)
    : listHelp.split(/[\s,[\]|]+/u).includes('--json');
  return hasJson && ['install', 'uninstall', 'enable', 'disable'].every((name) => commandNames.includes(name));
}

/** Preserve input order and wait for every launched probe, including failure cleanup. */
async function settleDiscovery<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(tasks);
  // An earlier cancellation must not hide a sibling's unconfirmed cleanup.
  const cleanupFailure = settled.find((item) => item.status === 'rejected'
    && item.reason instanceof NativeCliError && item.reason.cleanupError);
  if (cleanupFailure?.status === 'rejected') throw cleanupFailure.reason;
  return settled.map((item) => {
    if (item.status === 'rejected') throw item.reason;
    return item.value;
  });
}

const MAX_CONCURRENT_CANDIDATE_PROBES = 4;
async function checkCandidates<T, R>(candidates: readonly T[], batchSize: number,
  check: (candidate: T) => Promise<R>): Promise<R[]> {
  const checked: R[] = [];
  for (let start = 0; start < candidates.length; start += batchSize) {
    checked.push(...await settleDiscovery(candidates.slice(start, start + batchSize).map(check)));
  }
  return checked;
}

async function discoverCli(platform: keyof typeof cliProfiles, ctx: ReadContext): Promise<DiscoveryResult> {
  const profile = cliProfiles[platform];
  const products: ProductInstallation[] = [];
  const candidates = await cliPaths(profile.names, ctx);
  // Slow Windows launches can use one reserve shared across PATH entries.
  // Fast entries leave the reserve available to later candidates.
  const host = ctx.platform ?? process.platform;
  const arch = ctx.arch ?? process.arch;
  const env = ctx.env ?? process.env;
  const versionTimeoutMs = DEFAULT_AGENT_VERSION_PROBE_TIMEOUT_MS;
  const firstBudget = resolveReadOnlyProbeBudget({ kind: 'first-version', platform, isFirstCandidate: true }, host, arch, env);
  let extraVersionBudgetMs = Math.max(0, firstBudget.initialTimeoutMs - versionTimeoutMs);
  const diagnostics: Diagnostic[] = candidates.incomplete ? [diagnostic(platform, 'clientEntryUnresolved',
    'A client entry could not be inspected safely. Repair its permissions or launcher and check again.')] : [];
  const checkCandidate = async (executable: string): Promise<{ product: ProductInstallation; failure?: Diagnostic }> => {
    const entry: HostEntry = { kind: 'cli', executable, configRoot: resolvePlatformConfigRoot(platform, ctx) };
    const product = installation(platform, 'cli', entry, 'unknown', null, ['clientProbeFailed']);
    try {
      const invocation = await installationInvocation(product, ctx, ['--version']);
      const auditImage = platform === 'antigravity' ? await agyNativeAuditImage(executable, ctx) : undefined;
      const isFirstCandidate = executable === candidates.paths[0];
      const budget = isFirstCandidate
        ? firstBudget
        : resolveReadOnlyProbeBudget({ kind: 'first-version', platform, isFirstCandidate: false }, host, arch, env);
      const readVersion = async (): Promise<string | null> => {
        const startedAt = extraVersionBudgetMs > 0 ? performance.now() : undefined;
        let versionOutput: string;
        try {
          versionOutput = await probe(ctx, invocation.command, invocation.args, versionTimeoutMs + extraVersionBudgetMs);
        } catch (error) {
          if (!(error instanceof NativeCliError) || error.reason !== 'timeout') throw error;
          extraVersionBudgetMs = 0;
          if (!canRetryReadOnlyProbeTimeout(error, budget, ctx.signal)) throw error;
          versionOutput = await probe(ctx, invocation.command, invocation.args, budget.retryTimeoutMs!);
        } finally {
          if (startedAt !== undefined) {
            const extraElapsedMs = Math.max(0, Math.ceil(performance.now() - startedAt) - versionTimeoutMs);
            extraVersionBudgetMs = Math.max(0, extraVersionBudgetMs - extraElapsedMs);
          }
        }
        if (!profile.identity.test(versionOutput)
          && !(platform === 'pi' && await isPinnedPiEntry(ctx, invocation, versionOutput.trim()))) {
          const help = await probe(ctx, invocation.command, [...invocation.args.slice(0, -1), '--help']);
          if (!profile.identity.test(help)) {
            product.reasonCodes = ['clientIdentityUnconfirmed']; throw new Error('clientIdentityUnconfirmed');
          }
        }
        return platform === 'cursor' ? versionOutput.match(/\b(\d{4}\.\d{2}\.\d{2}-[a-z0-9]+)\b/u)?.[1] ?? null
          : extractStrictSemVerTokenFromVersionOutput(platform === 'opencode'
            ? versionOutput.replace(/\bopencode\s+v(?=\d)/giu, 'opencode ')
            : platform === 'copilot' ? versionOutput.replace(/^GitHub Copilot CLI ([^\s]+)\.\r?$/gmu, 'GitHub Copilot CLI $1') : versionOutput);
      };
      const version = ctx.placementProbeGroup
        ? await placementVersion(ctx, platform, product, invocation.command, invocation.args, readVersion) : await readVersion();
      product.version = version;
      if (platform === 'grok') {
        // Grok has an interface gate instead of an invented numeric minimum.
        const baseArgs = invocation.args.slice(0, -1);
        const help = await probe(ctx, invocation.command, [...baseArgs, 'plugin', '--help']);
        const list = await probe(ctx, invocation.command, [...baseArgs, 'plugin', 'list', '--help']);
        if (!grokManagementInterfaceConfirmed(help, list)) {
          product.availability = 'unsupported'; product.reasonCodes = ['clientInstallInterfaceUnsupported'];
          return { product };
        }
      }
      if (!version) {
        product.reasonCodes = ['clientVersionUnknown'];
        if (platform === 'grok') product.availability = 'available';
      }
      else {
        const compatible = platformVersionSupported(platform, version);
        product.availability = compatible ? 'available' : 'unsupported';
        product.reasonCodes = compatible ? [] : ['clientVersionUnsupported'];
        if (compatible && auditImage && sameNativeImage(auditImage, await agyNativeAuditImage(executable, ctx))) {
          product.nativeAuditImage = auditImage;
        }
      }
    } catch (error) {
      rethrowFatalError(error);
      ctx.signal?.throwIfAborted();
      return { product, failure: diagnostic(platform, product.reasonCodes[0]!,
        'The client identity, version, or read-only interface could not be confirmed. Repair the client and check again.') };
    }
    return { product };
  };
  // A shared reserve is spent in PATH order; do not let concurrent candidates
  // observe the same remaining budget. Keep Pi's existing narrower bound.
  const batchSize = extraVersionBudgetMs > 0 ? 1 : platform === 'pi' ? 2 : MAX_CONCURRENT_CANDIDATE_PROBES;
  for (const item of await checkCandidates(candidates.paths, batchSize, checkCandidate)) {
    products.push(item.product);
    if (item.failure) diagnostics.push(item.failure);
  }
  return result(platform, products, diagnostics);
}
function result(platform: PlatformTarget, installations: ProductInstallation[], diagnostics: Diagnostic[]): DiscoveryResult {
  const states = installations.map((item) => item.availability);
  const availability: Availability = states.includes('available') ? 'available' : states.includes('unknown') || diagnostics.length ? 'unknown'
    : states.includes('unsupported') ? 'unsupported' : states.includes('notApplicable') ? 'notApplicable' : 'missing';
  return { platform, availability, installations, diagnostics };
}
async function discoverCodex(ctx: ReadContext): Promise<DiscoveryResult> {
  const found = await discoverCodexExecutables({ ...ctx, queryRunner: ctx.runner });
  const products: ProductInstallation[] = [];
  const host = ctx.platform ?? process.platform;
  const arch = ctx.arch ?? process.arch;
  const env = ctx.env ?? process.env;
  const checkCandidate = async (candidate: typeof found.candidates[number]): Promise<ProductInstallation> => {
    const executable = candidate.manager.argsPrefix[0] ?? candidate.manager.command;
    const entry: HostEntry = { kind: 'cli', executable, configRoot: resolvePlatformConfigRoot('codex', ctx) };
    const product = installation('codex', candidate.manager.kind === 'app' ? 'app' : 'cli', entry, 'unknown', null, ['clientProbeFailed']);
    try {
      const args = [...candidate.manager.argsPrefix, '--version'];
      const budget = resolveReadOnlyProbeBudget({ kind: 'first-version', platform: 'codex', isFirstCandidate: candidate === found.candidates[0] }, host, arch, env);
      const readVersion = async () => {
        let output: string;
        try {
          output = await probe(ctx, candidate.manager.command, args, budget.initialTimeoutMs);
        } catch (error) {
          if (!canRetryReadOnlyProbeTimeout(error, budget, ctx.signal)) throw error;
          output = await probe(ctx, candidate.manager.command, args, budget.retryTimeoutMs!);
        }
        const version = extractStrictSemVerTokenFromVersionOutput(output);
        if (!version || !/\bcodex(?:-cli)?\b/iu.test(output) || candidate.expectedVersion && version !== candidate.expectedVersion) {
          throw new Error('clientIdentityUnconfirmed');
        }
        return version;
      };
      const version = ctx.placementProbeGroup
        ? await placementVersion(ctx, 'codex', product, candidate.manager.command, args, readVersion) : await readVersion();
      product.version = version;
      product.availability = platformVersionSupported('codex', version) ? 'available' : 'unsupported';
      product.reasonCodes = product.availability === 'available' ? [] : ['clientVersionUnsupported'];
    } catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); }
    return product;
  };
  // Windows keeps the first candidate's retry and cancellation gate ahead of
  // later launches; independent remaining candidates can share a probe batch.
  const first = host === 'win32' ? found.candidates[0] : undefined;
  if (first) products.push(await checkCandidate(first));
  products.push(...await checkCandidates(found.candidates.slice(first ? 1 : 0),
    MAX_CONCURRENT_CANDIDATE_PROBES, checkCandidate));
  for (const app of found.appsWithoutExecutable ?? []) {
    products.push(installation('codex', 'app', null, 'unsupported', null, ['clientInstallEntryUnavailable'], app));
  }
  for (const executable of found.appExecutables ?? []) {
    if (products.some((product) => product.product === 'app' && product.entry?.kind === 'cli' && product.entry.executable === executable)) continue;
    const shared = products.find((product) => product.entry?.kind === 'cli' && product.entry.executable === executable);
    if (shared) products.push(installation('codex', 'app', shared.entry, shared.availability, shared.version, [...shared.reasonCodes]));
  }
  const diagnostics = found.diagnostics.map(() => diagnostic('codex', 'clientDiscoveryIncomplete', 'Codex discovery could not complete safely. Repair the client entry or check again.'));
  if (found.foundEntry && !products.length && !diagnostics.length) diagnostics.push(diagnostic('codex', 'clientEntryUnresolved', 'A Codex entry exists but could not be resolved safely. Repair the client.'));
  return result('codex', products, diagnostics);
}

const APP_NAMES = { cursor: 'Cursor', antigravity: 'Antigravity', opencode: 'OpenCode' } as const;
type AppPlatform = keyof typeof APP_NAMES;
async function containedFile(root: string, file: string): Promise<string | null> {
  if (!await present(file)) return null;
  const [canonicalRoot, canonicalFile] = await Promise.all([fs.realpath(root), fs.realpath(file)]);
  const relative = path.relative(canonicalRoot, canonicalFile);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('appIdentityUnsafe');
  return canonicalFile;
}
async function smallText(file: string): Promise<string> {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('appMetadataInvalid');
  return fs.readFile(file, 'utf8');
}
async function appRuntime(platform: AppPlatform, root: string, product: ProductInstallation, ctx: ReadContext): Promise<void> {
  if (platform !== 'opencode') return;
  // Official DesktopCli resolves this packaged resources binary and its version
  // file. It is read in place; AW never stages the executable or starts serve.
  const runtime = await containedFile(path.dirname(root), path.join(root, (ctx.platform ?? process.platform) === 'win32' ? 'opencode-cli.exe' : 'opencode-cli'));
  if (!runtime) { product.availability = 'unsupported'; product.reasonCodes = ['clientLocalRuntimeMissing']; return; }
  if ((ctx.platform ?? process.platform) !== 'win32') await fs.access(runtime, constants.X_OK);
  let version: string | null = null;
  const versionFile = await containedFile(path.dirname(root), path.join(root, 'opencode-cli.version'));
  if (versionFile) {
    const value = (await smallText(versionFile)).trim();
    version = extractStrictSemVerTokenFromVersionOutput(value) === value ? value : null;
  } else {
    const output = await probe(ctx, runtime, ['--version']);
    if (/\bopencode\b/iu.test(output)) version = extractStrictSemVerTokenFromVersionOutput(output.replace(/\bopencode\s+v(?=\d)/giu, 'opencode '));
  }
  if (!version) { product.availability = 'unknown'; product.reasonCodes = ['clientRuntimeVersionUnknown']; return; }
  product.version = version;
  product.availability = platformVersionSupported('opencode', version) ? 'available' : 'unsupported';
  product.reasonCodes = product.availability === 'available' ? [] : ['clientRuntimeVersionUnsupported'];
  const remote = readEnvironmentValue(ctx.env ?? process.env, 'OPENCODE_SERVER_URL', ctx.platform);
  if (remote) {
    let local = false;
    try { local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(remote).hostname); } catch { /* Unknown endpoint is not a local runtime. */ }
    if (!local) { product.availability = 'unknown'; product.reasonCodes = ['clientLocalRuntimeUnconfirmed']; }
  }
}
function appProduct(platform: AppPlatform, root: string, ctx: ReadContext): ProductInstallation {
  const entry: HostEntry = { kind: 'directory', configRoot: resolvePlatformConfigRoot(platform, ctx) };
  const product = installation(platform, 'app', entry, 'unknown', null, ['clientVersionUnknown']);
  product.id = JSON.stringify([platform, 'app', root, entry.configRoot]);
  return product;
}
function cursorVersion(product: ProductInstallation, version: string): void {
  const match = version.match(/^(\d+)\.(\d+)(?:\.\d+)?$/u);
  if (!match) return;
  product.version = version;
  product.availability = Number(match[1]) > 3 || Number(match[1]) === 3 && Number(match[2]) >= 29 ? 'available' : 'unsupported';
  product.reasonCodes = product.availability === 'available' ? [] : ['clientVersionUnsupported'];
}
async function discoverApps(platform: AppPlatform, ctx: ReadContext): Promise<{ installations: ProductInstallation[]; diagnostics: Diagnostic[] }> {
  const installations: ProductInstallation[] = [];
  const diagnostics: Diagnostic[] = [];
  const os = ctx.platform ?? process.platform;
  const recordFailure = (error: unknown) => { rethrowFatalError(error); ctx.signal?.throwIfAborted();
    diagnostics.push(diagnostic(platform, 'appDiscoveryIncomplete', 'The App identity or local runtime could not be inspected safely. Repair the App and check again.')); };
  if (os === 'darwin') {
    const directories = ctx.macApplicationsDirectories ?? [path.join(resolveUserHome(ctx.env ?? process.env, os), 'Applications'), '/Applications'];
    for (const directory of directories) {
      const bundle = path.join(directory, `${APP_NAMES[platform]}.app`);
      let product: ProductInstallation | undefined;
      try {
        assertTestReadablePath(bundle, 'App discovery', 'Use isolated macApplicationsDirectories for App discovery.');
        const plist = await containedFile(bundle, path.join(bundle, 'Contents', 'Info.plist'));
        if (!plist) continue;
        const canonicalBundle = await fs.realpath(bundle);
        product = appProduct(platform, canonicalBundle, ctx);
        installations.push(product);
        const read = async (key: string) => (await probe(ctx, '/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist], undefined, 'on-failure')).trim();
        const identity = await read('CFBundleIdentifier');
        if (platform === 'cursor' && identity !== 'com.todesktop.230313mzl4w4u92'
          || platform === 'opencode' && identity !== 'ai.opencode.desktop') { installations.pop(); continue; }
        if (platform === 'antigravity' && (!identity.startsWith('com.google.') || await read('CFBundleName') !== 'Antigravity')) { installations.pop(); continue; }
        if (platform === 'antigravity') {
          // The official App is distributed into Applications. Validate the
          // sealed Google application, rather than treating a display name as identity.
          product.reasonCodes = ['appIdentityUnconfirmed'];
          await probe(ctx, '/usr/bin/codesign', ['--verify', '--strict', '-R=anchor apple generic and certificate leaf[subject.O] = "Google LLC"', canonicalBundle], undefined, 'on-failure');
          const signature = await probe(ctx, '/usr/bin/codesign', ['--display', '--verbose=2', canonicalBundle], undefined, 'on-failure');
          if (!/Authority=Developer ID Application: Google LLC \(/u.test(signature)
            || !signature.split(/\r?\n/u).includes(`Identifier=${identity}`)) continue;
          product.availability = 'available'; product.reasonCodes = [];
          try { product.version = extractStrictSemVerTokenFromVersionOutput(await read('CFBundleShortVersionString')); }
          catch (error) { rethrowFatalError(error); ctx.signal?.throwIfAborted(); }
        } else if (platform === 'cursor') cursorVersion(product, await read('CFBundleShortVersionString'));
        else await appRuntime(platform, path.join(canonicalBundle, 'Contents', 'Resources'), product, ctx);
      } catch (error) { if (product) { product.availability = 'unknown'; product.reasonCodes = ['appIdentityOrRuntimeUnconfirmed']; } recordFailure(error); }
    }
  } else if (os === 'win32' && platform !== 'antigravity') {
    const env = ctx.env ?? process.env;
    const directories = ctx.windowsApplicationsDirectories ?? [
      readEnvironmentValue(env, 'LOCALAPPDATA', os) ? path.join(readEnvironmentValue(env, 'LOCALAPPDATA', os)!, 'Programs') : undefined,
      readEnvironmentValue(env, 'ProgramFiles', os),
    ].filter((entry): entry is string => Boolean(entry));
    for (const directory of directories) {
      const root = path.join(directory, platform === 'cursor' ? 'cursor' : 'OpenCode');
      let product: ProductInstallation | undefined;
      try {
        const executable = await containedFile(root, path.join(root, `${APP_NAMES[platform]}.exe`));
        if (!executable) continue;
        product = appProduct(platform, await fs.realpath(root), ctx);
        installations.push(product);
        const metadata = JSON.parse(await probe({ ...ctx, env: { ...env, AW_DISCOVERY_EXECUTABLE: executable } }, 'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:AW_DISCOVERY_EXECUTABLE).VersionInfo | Select-Object ProductName,ProductVersion,OriginalFilename | ConvertTo-Json -Compress'])) as Record<string, unknown>;
        if (metadata.ProductName !== APP_NAMES[platform] || typeof metadata.OriginalFilename !== 'string'
          || metadata.OriginalFilename.toLowerCase() !== `${APP_NAMES[platform]}.exe`.toLowerCase()) {
          product.reasonCodes = ['appIdentityUnconfirmed']; continue;
        }
        if (platform === 'cursor' && typeof metadata.ProductVersion === 'string') cursorVersion(product, metadata.ProductVersion);
        else if (platform === 'opencode') await appRuntime(platform, path.join(root, 'resources'), product, ctx);
      } catch (error) { if (product) { product.availability = 'unknown'; product.reasonCodes = ['appIdentityOrRuntimeUnconfirmed']; } recordFailure(error); }
    }
    if (!directories.length) diagnostics.push(diagnostic(platform, 'appDiscoveryUnverified', 'The official Windows installation roots could not be resolved.'));
  } else if (os === 'linux' && platform !== 'antigravity') {
    const env = ctx.env ?? process.env;
    const dataHome = readEnvironmentValue(env, 'XDG_DATA_HOME', os) ?? path.join(resolveUserHome(env, os), '.local', 'share');
    const directories = ctx.linuxDesktopDirectories ?? [path.join(dataHome, 'applications'), '/usr/local/share/applications', '/usr/share/applications'];
    for (const directory of directories) {
      const desktop = path.join(directory, platform === 'opencode' ? 'ai.opencode.desktop.desktop' : 'cursor.desktop');
      let product: ProductInstallation | undefined;
      try {
        if (!await present(desktop)) continue;
        const metadata = await smallText(desktop);
        if (platform === 'opencode' ? !/^StartupWMClass=ai\.opencode\.desktop$/mu.test(metadata) || !/^Name=OpenCode$/mu.test(metadata)
          : !/^StartupWMClass=Cursor$/mu.test(metadata) || !/^Name=Cursor$/mu.test(metadata)) continue;
        const command = metadata.match(/^Exec=(?:"([^"\n]+)"|([^\s]+))/mu);
        const executable = command?.[1] ?? command?.[2];
        product = appProduct(platform, await fs.realpath(desktop), ctx);
        installations.push(product);
        if (!executable || !path.isAbsolute(executable) || !await present(executable)) {
          product.reasonCodes = ['clientLocalRuntimeUnconfirmed']; continue;
        }
        const root = path.dirname(await fs.realpath(executable));
        if (platform === 'opencode') await appRuntime(platform, path.join(root, 'resources'), product, ctx);
        else {
          const manifest = await containedFile(root, path.join(root, 'resources', 'app', 'product.json'));
          const packageFile = await containedFile(root, path.join(root, 'resources', 'app', 'package.json'));
          if (!manifest || !packageFile) { product.reasonCodes = ['appIdentityUnconfirmed']; continue; }
          const identity = JSON.parse(await smallText(manifest)) as Record<string, unknown>;
          if (identity.applicationName !== 'cursor' || identity.nameShort !== 'Cursor') { product.reasonCodes = ['appIdentityUnconfirmed']; continue; }
          const pkg = JSON.parse(await smallText(packageFile)) as Record<string, unknown>;
          if (typeof pkg.version === 'string') cursorVersion(product, pkg.version);
        }
      } catch (error) { if (product) { product.availability = 'unknown'; product.reasonCodes = ['appIdentityOrRuntimeUnconfirmed']; } recordFailure(error); }
    }
  } else diagnostics.push(diagnostic(platform, 'appDiscoveryUnverified', 'This OS has no verified bounded discovery entry for the official App. Check the App settings or use a supported CLI.'));
  return { installations, diagnostics };
}

export async function discoverPlatform(platform: PlatformTarget, ctx: ReadContext): Promise<DiscoveryResult> {
  ctx.signal?.throwIfAborted();
  if (!ctx.discoveryCache) return discoverPlatformUncached(platform, ctx);
  const env = ctx.env ?? process.env;
  const host = ctx.platform ?? process.platform;
  let configRoot: string;
  try { configRoot = resolvePlatformConfigRoot(platform, ctx); }
  catch { return discoverPlatformUncached(platform, ctx); }
  // Discovery probes only client identity and management interfaces. Scope does
  // not change those facts; relative PATH/config inputs must still stay distinct.
  const searchPath = readEnvironmentValue(env, 'PATH', host)?.split(host === 'win32' ? ';' : ':')
    .map((directory) => path.resolve(ctx.cwd, directory.replace(/^"|"$/gu, '')));
  const key = JSON.stringify({ platform, searchPath, configRoot,
    home: resolveUserHome(env, host), env: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
    host, arch: ctx.arch ?? process.arch,
    macApplicationsDirectories: ctx.macApplicationsDirectories, windowsApplicationsDirectories: ctx.windowsApplicationsDirectories,
    linuxDesktopDirectories: ctx.linuxDesktopDirectories });
  let entries = ctx.discoveryCache.get(key);
  if (!entries) {
    entries = [];
    ctx.discoveryCache.set(key, entries);
  }
  let cached = entries.find((entry) => entry.runner === ctx.runner && entry.signal === ctx.signal);
  if (!cached) {
    cached = { runner: ctx.runner, signal: ctx.signal, result: discoverPlatformUncached(platform, ctx) };
    entries.push(cached);
  }
  const result = await cached.result;
  ctx.signal?.throwIfAborted();
  return structuredClone(result);
}
async function discoverPlatformUncached(platform: PlatformTarget, ctx: ReadContext): Promise<DiscoveryResult> {
  try {
    ctx.signal?.throwIfAborted();
    if (platform === 'generic') {
      const entry: HostEntry = { kind: 'generic', root: resolvePlatformConfigRoot(platform, ctx) };
      return result(platform, [installation(platform, 'generic', entry, 'notApplicable', null, ['clientNotApplicable'])], []);
    }
    if (platform === 'codex') return await discoverCodex(ctx);
    if (platform === 'cursor' || platform === 'antigravity' || platform === 'opencode') {
      const [cli, app] = await settleDiscovery<Pick<DiscoveryResult, 'installations' | 'diagnostics'>>([
        discoverCli(platform, ctx), discoverApps(platform, ctx),
      ]);
      return result(platform, [...cli!.installations, ...app!.installations], [...cli!.diagnostics, ...app!.diagnostics]);
    }
    return await discoverCli(platform, ctx);
  } catch (error) {
    rethrowFatalError(error);
    ctx.signal?.throwIfAborted();
    return result(platform, [], [diagnostic(platform, 'clientDiscoveryIncomplete', 'The client discovery could not complete. Check permissions and retry.')]);
  }
}
export async function discoverPlatforms(ctx: ReadContext,
  onTargetProbed?: (completed: number, total: number, target: PlatformTarget) => void): Promise<DiscoveryResult[]> {
  let completed = 0;
  return settleDiscovery(PLATFORM_TARGETS.map(async (platform) => {
    const result = await discoverPlatform(platform, ctx);
    completed += 1;
    try { onTargetProbed?.(completed, PLATFORM_TARGETS.length, platform); }
    catch { /* progress observers cannot fail discovery */ }
    return result;
  }));
}
export function targetAvailabilityViews(discovery: readonly DiscoveryResult[], selected: readonly PlatformTarget[]): TargetAvailabilityView[] {
  return discovery.map((item) => ({ ...item, id: item.platform, displayName: TARGET_DISPLAY_NAMES[item.platform], selected: selected.includes(item.platform),
    recovery: item.availability === 'available' ? [] : item.availability === 'notApplicable' ? ['General output. No client is required.']
      : [`Install or repair ${TARGET_DISPLAY_NAMES[item.platform]}, then check again.`, 'Forced selection saves the preference. It does not bypass installation requirements.'] }));
}
export function requiresTargetConfirmation(availability: Availability): boolean {
  return availability !== 'available' && availability !== 'notApplicable';
}
export class TargetSelectionConfirmationRequiredError extends Error {
  constructor(readonly availability: TargetAvailabilityView[]) {
    super('targetSelectionConfirmationRequired');
    this.name = 'TargetSelectionConfirmationRequiredError';
  }
}
