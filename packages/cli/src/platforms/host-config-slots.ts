import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import { isPathInside } from '@lesliechan721/aw-plugin-core/fs-entries';
import { NATIVE_PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/manifest';
import { tryParseStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';
import { parseTree, type Node as JsonNode, type ParseError as JsonError } from 'jsonc-parser';
import { ParseError, parseTOML, type AST } from 'toml-eslint-parser';
import type { PlatformTarget, Scope } from '../types.js';
import { rethrowFatalError } from '../utils/codex-executable-discovery.js';
import { NativeCliError, runNativeCliChecked } from '../utils/native-cli.js';
import { assertRealFileParentWithinRoot, assertSafeFileMutationPath } from '../utils/safe-fs.js';
import { canonicalizePathThroughExistingAncestor, getClaudeHome, getCodexHome, realpathNativeSync, resolveAbsoluteAwHome, resolveRequiredCanonicalRepoRoot,
  resolveUserHome } from '../utils/state-paths.js';
import { assertTestReadablePath } from '../utils/test-path-fence.js';
import type { DeploymentObservation, ReadContext } from './contracts.js';
import { discoverPlatform, installationInvocation, resolvePlatformConfigRoot, selectNativeProduct } from './discovery.js';
import { canRetryReadOnlyProbeTimeout, resolveReadOnlyProbeBudget } from './read-only-retry-policy.js';

export type HostConfigFormat = 'toml' | 'json' | 'jsonc';
export type HostConfigCorruptionReason = 'hostConfigSyntaxInvalid' | 'hostConfigDuplicateKey'
  | 'hostConfigSchemaInvalid' | 'hostConfigEncodingInvalid';
export type HostConfigUnreadableReason = 'unsafePath' | 'permissionDenied' | 'fileTooLarge' | 'entryLimitExceeded'
  | 'readFailed' | 'projectRootUnavailable' | 'configRootInvalid'
  | 'grokProjectAuthorizationDenied' | 'grokProjectAuthorizationUnconfirmed';
type Location = { line?: number; column?: number };
export type HostConfigSlotStatus =
  | { state: 'absent' }
  | { state: 'valid' }
  | ({ state: 'corrupted'; format: HostConfigFormat; reasonCode: HostConfigCorruptionReason } & Location)
  | { state: 'unreadable'; reasonCode: HostConfigUnreadableReason };

type Target = Exclude<PlatformTarget, 'generic'>;
export interface ResolvedHostConfigSlot {
  readonly target: Target;
  readonly scope: Scope;
  readonly format: HostConfigFormat;
  readonly filePath: string;
  readonly allowedRoot: string;
  readonly peerUserFilePath?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Never extract text from parser messages. JSON offsets and TOML columns count UTF-16 code units. */
export function extractSafeParseLocation(error: unknown, text?: string): Location {
  if (!record(error)) return {};
  if (text !== undefined) {
    const offset = error.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return {};
    let line = 1;
    let start = 0;
    for (let i = 0; i < offset; i++) {
      if (text[i] !== '\r' && text[i] !== '\n') continue;
      if (text[i] === '\r' && text[i + 1] === '\n' && i + 1 < offset) i++;
      line++;
      start = i + 1;
    }
    return { line, column: offset - start + 1 };
  }
  const line = error.lineNumber ?? error.line;
  const column = error.lineNumber !== undefined && typeof error.column === 'number' ? error.column + 1 : error.column;
  return positive(line) ? { line, ...(positive(column) ? { column } : {}) } : {};
}

export function hostConfigError(error: Error, reasonCode: HostConfigCorruptionReason, location: Location = {}): Error {
  return Object.assign(error, { reasonCode, ...location });
}

export function decodeHostConfig(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw hostConfigError(new Error('Check the host configuration file encoding. UTF-8 is required.'), 'hostConfigEncodingInvalid'); }
}

export function parseHostToml(text: string, message: string): AST.TOMLProgram {
  try { return parseTOML(text); }
  catch (error) {
    if (!(error instanceof ParseError)) throw error;
    // The parser exposes coordinates but no error code. Compare its constant diagnostic without forwarding it.
    const duplicate = error.message === new ParseError('dupe-keys', 0, 1, 0).message;
    throw hostConfigError(new Error(message), duplicate ? 'hostConfigDuplicateKey' : 'hostConfigSyntaxInvalid',
      extractSafeParseLocation(error));
  }
}

export function checkUniqueHostFields(node: JsonNode, text: string, conflict: () => Error): void {
  const keys = new Set<string>();
  for (const property of node.children ?? []) {
    const key = property.children?.[0];
    if (!key) continue;
    if (keys.has(key.value)) throw hostConfigError(conflict(), 'hostConfigDuplicateKey', extractSafeParseLocation(key, text));
    keys.add(key.value);
  }
}

type SlotContext = Pick<ReadContext, 'cwd' | 'env' | 'platform'>;
type SlotPath = Pick<ResolvedHostConfigSlot, 'allowedRoot' | 'filePath'>;
type CheckResult = 'entryLimitExceeded' | void;
interface SlotDefinition {
  format: HostConfigFormat;
  user(ctx: SlotContext): SlotPath | Promise<SlotPath>;
  project?: (root: string, ctx: SlotContext) => string | Promise<string>;
  validate(text: string): Promise<CheckResult>;
}

function fileIn(allowedRoot: string, name: string): SlotPath {
  return { allowedRoot, filePath: path.join(allowedRoot, name) };
}

function invalidSchema(): never {
  throw hostConfigError(new Error('Check the structure of the host configuration.'), 'hostConfigSchemaInvalid');
}

function strictSettings(text: string): Record<string, unknown> {
  let settings: unknown;
  try { settings = JSON.parse(text); }
  catch {
    const errors: JsonError[] = [];
    parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
    throw hostConfigError(new Error('Check the JSON syntax.'), 'hostConfigSyntaxInvalid', extractSafeParseLocation(errors[0], text));
  }
  if (!record(settings)) invalidSchema();
  return settings;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function checkActivation(text: string, target: 'claude' | 'copilot'): void {
  const { enabledPlugins } = strictSettings(text);
  if (enabledPlugins === undefined) return;
  if (!record(enabledPlugins) || Object.values(enabledPlugins).some((value) =>
    typeof value !== 'boolean' && !(target === 'claude' && strings(value)))) invalidSchema();
}

async function checkPi(text: string): Promise<CheckResult> {
  const settings = strictSettings(text);
  const packages = settings.packages ?? [];
  const extensions = settings.extensions ?? [];
  if (!Array.isArray(packages) || !Array.isArray(extensions)) invalidSchema();
  if (packages.length + extensions.length > 256 || packages.some((entry) =>
    record(entry) && Array.isArray(entry.extensions) && entry.extensions.length > 256)) return 'entryLimitExceeded';
  if (!strings(extensions)) invalidSchema();
  for (const entry of packages) {
    if (typeof entry === 'string') continue;
    if (!record(entry) || typeof entry.source !== 'string'
      || entry.extensions !== undefined && !strings(entry.extensions)) invalidSchema();
  }
}

// Parsers also consume the safe error helpers above. Load only the selected adapter on demand.
const definitions: Record<Target, SlotDefinition> = {
  codex: {
    format: 'toml',
    user: (ctx) => fileIn(getCodexHome(ctx.env, ctx.platform), 'config.toml'),
    project: (root) => path.join(root, '.codex', 'config.toml'),
    async validate(text) { (await import('../utils/codex-config.js')).parseTomlDocument(text); },
  },
  claude: {
    format: 'json',
    user: (ctx) => fileIn(getClaudeHome(ctx.env, ctx.platform), 'settings.json'),
    project: (root) => path.join(root, '.claude', 'settings.local.json'),
    async validate(text) { checkActivation(text, 'claude'); },
  },
  copilot: {
    format: 'json',
    user: (ctx) => fileIn(resolvePlatformConfigRoot('copilot', ctx), 'settings.json'),
    project: (root) => path.join(root, '.github', 'copilot', 'settings.local.json'),
    async validate(text) { checkActivation(text, 'copilot'); },
  },
  opencode: {
    format: 'jsonc',
    async user(ctx) {
      const root = (await import('./layout.js')).getOpenCodePermissionRoot(ctx);
      if (!root) throw new Error('configRootInvalid');
      return fileIn(root, 'opencode.json');
    },
    project: (root) => path.join(root, 'opencode.json'),
    async validate(text) { (await import('./opencode-permission-config.js')).parseOpenCodePermissionDocument(text, true); },
  },
  grok: {
    format: 'toml',
    user: (ctx) => fileIn(resolvePlatformConfigRoot('grok', ctx), 'config.toml'),
    async project(projectRoot, ctx) {
      return (await import('./grok-permission-config.js')).getGrokPermissionConfigPath(ctx, { kind: 'project', projectRoot });
    },
    async validate(text) { (await import('./grok-permission-document.js')).parseGrokPermissionDocument(text, { validatePlugins: true }); },
  },
  antigravity: {
    format: 'json',
    async user(ctx) {
      const filePath = await (await import('./antigravity-permissions.js')).getAntigravityGlobalPermissionPath(ctx);
      if (!filePath) throw new Error('configRootInvalid');
      return { filePath, allowedRoot: await canonicalizePathThroughExistingAncestor(resolveUserHome(ctx.env, ctx.platform)) };
    },
    async validate(text) { (await import('./antigravity-permissions.js')).parseAntigravityPermissionDocument(text); },
  },
  pi: {
    format: 'json',
    user: (ctx) => fileIn(resolvePlatformConfigRoot('pi', ctx), 'settings.json'),
    project: (root) => path.join(root, '.pi', 'settings.json'),
    validate: checkPi,
  },
};

export function isRecoverableHostConfigSlot(target: PlatformTarget, scope: Scope): boolean {
  return target !== 'generic' && Object.hasOwn(definitions, target)
    && (scope === 'user' || scope === 'project' && definitions[target].project !== undefined);
}

function absolute(file: string, paths: typeof path): boolean {
  return paths.isAbsolute(file) && !file.includes('\0') && (paths !== path.win32 || !/^[\\/](?![\\/])/u.test(file));
}

export function sameHostConfigPath(left: string, right: string, paths = path): boolean {
  return absolute(left, paths) && absolute(right, paths) && paths.relative(left, right) === '';
}

// Check the repository owning the file, even when the caller is in a neutral User workspace.
// Derive each possible root from the slot itself so a nested .git cannot hide an outer project.
export async function hasHostConfigAlias(slot: ResolvedHostConfigSlot, ctx: SlotContext): Promise<boolean> {
  const samePath = (left: string, right: string) => sameHostConfigPath(left, right)
    || process.platform === 'darwin' && sameHostConfigPath(left.toLowerCase(), right.toLowerCase());
  try {
    if (slot.scope === 'project') return !slot.peerUserFilePath
      || samePath(slot.filePath, await canonicalizePathThroughExistingAncestor(slot.peerUserFilePath));
    const file = await canonicalizePathThroughExistingAncestor(slot.filePath);
    const home = await canonicalizePathThroughExistingAncestor(resolveUserHome(ctx.env, ctx.platform));
    const writable = await Promise.all(Object.values(definitions).map(definition => definition.project?.('.', ctx)));
    const protectedFiles = [...writable, path.join('.claude', 'settings.json'),
      path.join('.github', 'copilot', 'settings.json'), 'opencode.jsonc',
      path.join('.opencode', 'opencode.json'), path.join('.opencode', 'opencode.jsonc'),
      path.join('.pi', 'subagents.json'), path.join('.grok', 'managed_config.toml')];
    for (const relative of protectedFiles) {
      if (!relative) continue;
      const root = relative.split(path.sep).reduce(parent => path.dirname(parent), file);
      if (samePath(root, home)) continue;
      if (!samePath(file, path.join(root, relative))) continue;
      for (const marker of ['.git', 'pnpm-workspace.yaml']) {
        try { await fs.lstat(path.join(root, marker)); return true; }
        catch (error) {
          if (!record(error) || error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return true;
        }
      }
    }
    return false;
  } catch { return true; }
}

// Normalize system aliases only. Resolving arbitrary parents here could conceal a substituted host directory.
function hostPath(file: string): string {
  const normalized = path.normalize(file);
  return process.platform === 'darwin'
    ? normalized.replace(/^\/(var|tmp|etc)(?=\/|$)/u, (alias) => realpathNativeSync(alias)) : normalized;
}

function rootError(reasonCode: 'configRootInvalid' | 'projectRootUnavailable'): Error {
  return Object.assign(new Error(reasonCode), { code: reasonCode, reasonCode });
}

export async function resolveHostConfigSlot(input: SlotContext & { target: PlatformTarget; scope: Scope }): Promise<ResolvedHostConfigSlot> {
  const { target, scope } = input;
  if (target === 'generic' || !isRecoverableHostConfigSlot(target, scope)) throw new Error('hostConfigSlotUnsupported');
  const definition = definitions[target];
  const { format } = definition;
  let user: SlotPath;
  try {
    const { filePath, allowedRoot } = await definition.user(input);
    if (!absolute(allowedRoot, path) || !isPathInside(allowedRoot, filePath, { allowEqual: false })) throw rootError('configRootInvalid');
    user = { filePath: hostPath(filePath), allowedRoot: hostPath(allowedRoot) };
  } catch { throw rootError('configRootInvalid'); }
  if (scope === 'user') return { target, scope, format, ...user };
  const allowedRoot = await resolveRequiredCanonicalRepoRoot(input.cwd).catch(() => { throw rootError('projectRootUnavailable'); });
  const filePath = await definition.project!(allowedRoot, input);
  return { target, scope, format, filePath, allowedRoot, peerUserFilePath: user.filePath };
}

export async function matchRecoverableHostConfigSlotByPath(input: SlotContext & {
  filePath: string; target?: PlatformTarget; scope?: Scope;
}): Promise<ResolvedHostConfigSlot | null> {
  if (!absolute(input.filePath, path)) return null;
  const file = hostPath(input.filePath);
  let match: ResolvedHostConfigSlot | null = null;
  for (const target of input.target ? [input.target] : NATIVE_PLATFORM_TARGETS) {
    for (const scope of input.scope ? [input.scope] : ['user', 'project'] as const) {
      if (!isRecoverableHostConfigSlot(target, scope)) continue;
      const slot = await resolveHostConfigSlot({ ...input, target, scope }).catch(() => null);
      if (!slot || !sameHostConfigPath(file, slot.filePath)) continue;
      if (match || await hasHostConfigAlias(slot, input)) return null;
      match = slot;
    }
  }
  return match;
}

type Authorization = NonNullable<DeploymentObservation['grokScopeAuthorization']>;
interface InspectContext extends SlotContext {
  signal?: AbortSignal;
  runner?: ReadContext['runner'];
  grokScopeAuthorization?: Authorization;
  probeGrokScopeAuthorization?: (ctx: ReadContext) => Promise<Authorization>;
}
const maxBytes = 1024 * 1024;

// No plugin binding exists during recovery. Query only the verified CLI in this exact project.
async function liveGrokAuthorization(ctx: ReadContext): Promise<Authorization> {
  const product = selectNativeProduct((await discoverPlatform('grok', ctx)).installations);
  if (!product) return 'unknown';
  const args = ['inspect', '--json'];
  const invocation = await installationInvocation(product, ctx, args);
  const budget = resolveReadOnlyProbeBudget({ kind: 'json-inventory', route: 'grok-directory', args },
    ctx.platform ?? process.platform, process.arch, ctx.env ?? process.env);
  const query = (timeoutMs: number) => runNativeCliChecked({ ...invocation, timeoutMs }, ctx.runner);
  const { stdout, stderr } = await query(budget.initialTimeoutMs).catch((error) => {
    if (!canRetryReadOnlyProbeTimeout(error, budget, ctx.signal)) throw error;
    return query(budget.retryTimeoutMs!);
  });
  if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > maxBytes) return 'unknown';
  const observation: unknown = JSON.parse(stdout);
  if (!record(observation) || typeof observation.grokVersion !== 'string' || !tryParseStrictSemVer(observation.grokVersion)
    || product.version !== null && observation.grokVersion !== product.version
    || typeof observation.projectRoot !== 'string' || !sameHostConfigPath(observation.projectRoot, ctx.cwd)) return 'unknown';
  return observation.projectTrusted === true ? 'granted' : observation.projectTrusted === false ? 'denied' : 'unknown';
}

async function grokAuthorization(slot: ResolvedHostConfigSlot, input: InspectContext): Promise<Authorization> {
  const ctx = { ...input, cwd: slot.allowedRoot };
  try {
    const { grokProjectPermissionsAuthorized } = await import('./grok-permission-config.js');
    if (!await grokProjectPermissionsAuthorized(ctx, path.dirname(slot.peerUserFilePath!), slot.allowedRoot)) return 'denied';
    return input.grokScopeAuthorization ?? await (input.probeGrokScopeAuthorization ?? liveGrokAuthorization)(ctx);
  } catch (error) {
    // Preserve the interruption/cleanup contract without the original invocation, environment or command output.
    if (error instanceof NativeCliError) {
      rethrowFatalError(new NativeCliError({ invocation: { command: 'grok', args: [], env: {} },
        reason: error.reason, exitCode: error.exitCode, stdout: '', stderr: '',
        cleanupError: error.cleanupError && new Error('Native CLI cleanup could not be confirmed.') }));
    } else if (error instanceof Error && error.name === 'AbortError') {
      throw new DOMException('Grok observation was interrupted.', 'AbortError');
    }
    input.signal?.throwIfAborted();
    return 'unknown';
  }
}

interface Inspection {
  // Internal evidence for the recovery advisor. Public diagnostics project only safe parser fields.
  status: HostConfigSlotStatus & { recoveryContext?: 'project' };
  rawBytes?: Buffer;
  digest?: string;
}

function unreadable(reasonCode: HostConfigUnreadableReason): Inspection {
  return { status: { state: 'unreadable', reasonCode } };
}

function readFailure(error: unknown, fallback: 'unsafePath' | 'readFailed'): Inspection {
  const code = record(error) ? error.code : undefined;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { status: { state: 'absent' } };
  if (code === 'EACCES' || code === 'EPERM') return unreadable('permissionDenied');
  if (code === 'ELOOP' || code === 'EISDIR') return unreadable('unsafePath');
  return unreadable(fallback);
}

export async function inspectHostConfigSlot(slot: ResolvedHostConfigSlot, input: InspectContext): Promise<Inspection> {
  input.signal?.throwIfAborted();
  const { target, scope, filePath, allowedRoot, format } = slot;
  const expected = await resolveHostConfigSlot({ ...input, target, scope }).catch((error: unknown) =>
    record(error) && error.reasonCode === 'projectRootUnavailable' ? 'projectRootUnavailable' : 'configRootInvalid');
  if (typeof expected === 'string') return unreadable(expected);
  if (filePath !== expected.filePath || allowedRoot !== expected.allowedRoot || format !== expected.format
    || slot.peerUserFilePath !== expected.peerUserFilePath) return unreadable('unsafePath');
  if (target === 'grok' && scope === 'project') {
    const authorization = await grokAuthorization(slot, input);
    if (authorization !== 'granted') return unreadable(authorization === 'denied'
      ? 'grokProjectAuthorizationDenied' : 'grokProjectAuthorizationUnconfirmed');
  }
  input.signal?.throwIfAborted();
  assertTestReadablePath(filePath, 'Host configuration');
  if (await hasHostConfigAlias(slot, input)) return unreadable('unsafePath');
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.nlink !== 1) return unreadable('unsafePath');
    if (stat.size > maxBytes) return unreadable('fileTooLarge');
  } catch (error) { return readFailure(error, 'readFailed'); }
  try {
    const options = { filePath, allowedRoot, label: 'Host configuration' };
    await assertSafeFileMutationPath(options);
    await assertRealFileParentWithinRoot(options);
    if (!sameHostConfigPath(await fs.realpath(allowedRoot), allowedRoot)) return unreadable('unsafePath');
  } catch (error) { return readFailure(error, 'unsafePath'); }
  let bytes: Buffer;
  try { bytes = await fs.readFile(filePath); }
  catch (error) { return readFailure(error, 'readFailed'); }
  input.signal?.throwIfAborted();
  if (bytes.length > maxBytes) return unreadable('fileTooLarge');
  try {
    const limit = await definitions[target].validate(decodeHostConfig(bytes));
    return limit ? unreadable(limit) : { status: { state: 'valid' } };
  } catch (error) {
    const reasonCode = record(error) ? error.reasonCode : undefined;
    if (reasonCode !== 'hostConfigSyntaxInvalid' && reasonCode !== 'hostConfigSchemaInvalid'
      && reasonCode !== 'hostConfigDuplicateKey' && reasonCode !== 'hostConfigEncodingInvalid') return unreadable('readFailed');
    // The recovery writer needs only the digest. Keep configuration bytes out of serializable results.
    const anchored = target === 'pi' && scope === 'user'
      && !sameHostConfigPath(allowedRoot, hostPath(resolvePlatformConfigRoot('pi', { ...input,
        cwd: path.join(resolveAbsoluteAwHome(input.env), 'runtime', 'user') })))
      && await resolveRequiredCanonicalRepoRoot(input.cwd).then(root => sameHostConfigPath(root, input.cwd), () => false);
    return { status: { state: 'corrupted', format, reasonCode, ...extractSafeParseLocation(error),
      ...(anchored ? { recoveryContext: 'project' } : {}) },
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
  }
}
