#!/usr/bin/env node

import { createPublicCommandInterruption } from './commands/public-interruption.js';
import { CLI_OUTPUT_SCHEMA_VERSION, commandResult, isCommandResult, publicExitCode, renderPublicResult, safePublicMessage, type CommandResult, type Confirmation } from './output/public-result.js';
import type { ConfigLayerError } from './utils/config-platforms.js';
import { isPublicResultCommandId, type PublicResultCommandId } from './output/public-command-ids.js';
import { createCliProgressController, resolveCliProgressMode } from './output/cli-progress.js';
import { resolveTerminalCapabilities } from './output/render/style.js';
import { reportCliPhase, withCliPhase, type CliPhase } from './output/model.js';
import fs from 'node:fs';
import path from 'node:path';
import type { PublicCommandInterruption } from './commands/public-interruption.js';
import { fileURLToPath } from 'node:url';
import { registerBeforeSignalExit, withNativeCliInterruption } from './utils/native-cli-interruption.js';

import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import {
  compilePluginConfigDefinition, selectPluginConfigProfile, PLATFORM_TARGETS,
  CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS, CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS,
} from '@lesliechan721/aw-plugin-core/manifest';

import type { CatalogSourceMutationReceipt } from './commands/catalog-source.js';
import {
  createCliExecutionContext,
  emitCommandEvent,
  type CliExecutionContext,
  type CliExecutionContextInput,
  type CliIo,
  type CommandDiagnosticsInput,
} from './commands/runtime.js';
import {
  parseContextValue,
  parsePlatformTargetValue,
  parseScopeValue,
  resolveScriptTimeoutMs,
} from './commands/options.js';
import { createNoopReporter, formatWarnings } from './output/reporter.js';
import { redactString, redactValue } from './output/redact.js';
import { resolveCliPackageRoot } from './utils/paths.js';
import type { resolveConfigRead } from './utils/plugin-config.js';
import type { ConfigApplyInterruptedError } from './utils/plugin-config-write.js';
import { assertStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';
import type { ResolvedCatalogPlugin } from './utils/multi-source-catalog.js';
import {
  sanitizeCatalogSourceError,
  sanitizeCatalogSourceErrorMessage,
} from './utils/catalog-public-error.js';
import { catalogGenerationErrorCode } from './utils/catalog-generation-error.js';
import type { CatalogOperationContext } from './utils/catalog-operation-context.js';
import type { AwHomeMutationToken } from './utils/aw-home-mutation-lock.js';
import type {
  ConfigFieldEntry,
  ConfigMutationCommand,
  PlatformTarget,
  RebuildReceiptOverallState,
  Scope,
} from './types.js';
import type { ReviewInspectionPlatform, ReviewInspectionFailureReceipt, ReviewInspectionReceipt, ReviewInspectionView } from './commands/review-inspection.js';
import type { ReviewPreparationV1 } from './commands/review-preparation.js';
import {
  getPluginCapabilitiesResult,
  parsePluginCapabilitySurface,
  renderPluginCapabilities,
} from './commands/plugin-capabilities.js';
import type { RecoveryReceipt } from './recovery/receipt.js';
import { registerManagedCommandCli } from './commands/managed-command-registration.js';

export type { CliIo } from './commands/runtime.js';
export type {
  CatalogStoreEntryCategory,
  CatalogStoreEntryStatus,
  CatalogStoreInspectionEntry,
  CatalogStorePruneFailureResult,
  CatalogStorePruneResult,
  CatalogStoreStatusFailureResult,
  CatalogStoreStatusResult,
} from './commands/catalog-store.js';
export type CliRuntimeOptions = CliExecutionContextInput;
const receiptSinks = new WeakMap<(text: string) => void, (value: unknown) => void>();

function createDefaultIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

function writeLine(write: (text: string) => void, line: string): void {
  write(`${line}\n`);
}

function strictValueOption(
  flags: string,
  description: string,
  choices?: readonly string[],
): Option {
  let seen = false;
  const option = new Option(flags, description);
  if (choices) option.choices([...choices]);
  return option.argParser((value: string) => {
    if (seen) throw new InvalidArgumentError(`${option.long} can be specified only once.`);
    if (choices && !choices.includes(value)) {
      throw new InvalidArgumentError(`${option.long} must be one of: ${choices.join(', ')}.`);
    }
    seen = true;
    return value;
  });
}

function collectUniqueOption(value: string, previous: string[] = []): string[] {
  return previous.includes(value) ? previous : [...previous, value];
}

function renderReviewSkills(
  write: (text: string) => void,
  skills: Array<{
    skill: string;
    profile: { platform: string; scope: string };
    state: string;
    finalPath: string | null;
  }>,
  issues: Array<{ code: string; message: string }>,
): void {
  for (const skill of skills) {
    writeLine(
      write,
      `${skill.skill}\t${skill.profile.platform}/${skill.profile.scope}\t${skill.state}\t${skill.finalPath ?? '-'}`,
    );
  }
  for (const issue of issues) writeLine(write, `${issue.code}: ${issue.message}`);
}

function renderReviewInspection(
  write: (text: string) => void,
  receipt: ReviewInspectionReceipt | ReviewInspectionFailureReceipt,
): void {
  writeLine(write, `Review inspection (${receipt.view}): ${receipt.ok ? 'ok' : 'failed'}`);
  renderReviewSkills(write, receipt.skills, receipt.issues);
}

function renderReviewPreparation(
  write: (text: string) => void,
  receipt: ReviewPreparationV1,
): void {
  writeLine(write, `Review preparation: ${receipt.ok ? 'complete' : 'failed'}`);
  if (receipt.sourceBindingPath) writeLine(write, `Source binding: ${receipt.sourceBindingPath}`);
  renderReviewSkills(write, receipt.skills, receipt.issues);
}

function writeWarnings(
  write: (text: string) => void,
  warnings: string[],
  options: { actionableOnly?: boolean } = {},
): void {
  for (const warning of formatWarnings(warnings, options)) {
    writeLine(write, warning);
  }
}

function resolveCliVersion(): string {
  const packageJsonPath = path.join(resolveCliPackageRoot(), 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
    version?: unknown;
  };
  return assertStrictSemVer(packageJson.version, 'packages/cli/package.json version');
}

interface RawDiagnosticsOptions {
  color?: boolean;
  progress?: boolean;
  verbose?: boolean;
  debug?: boolean;
  logFile?: string;
}

interface RawConfigOptions extends RawDiagnosticsOptions {
  context?: string;
  platform?: string;
  target?: string[];
  json?: boolean;
  valueJson?: string;
  valueStdin?: boolean;
  preset?: string;
  yes?: boolean;
  apply?: boolean;
  scriptTimeout?: string;
}

class WriteCommandRequestError extends Error {
  readonly code = 'invalidArguments';
}

function normalizeWriteRequest<T>(normalize: () => T): T {
  try {
    return normalize();
  } catch (error) {
    throw new WriteCommandRequestError(error instanceof Error ? error.message : String(error));
  }
}

interface PreparsedConfigMutationJsonRequest {
  command: ConfigMutationCommand;
  plugin?: string;
}

async function configMutationFailure(
  error: unknown,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ code: string; message: string; configWrite: 'notStarted' | 'failed' | 'succeeded'; apply?: ConfigApplyInterruptedError['apply'] }> {
  const { ConfigApplyInterruptedError, configWriteStateForError } = await import('./utils/plugin-config-write.js');
  const { catalogPublicationFailure } = await import('./commands/catalog-publication-inspection.js');
  if (error instanceof ConfigApplyInterruptedError) return { code: error.code, message: error.operationDiagnostic.safeMessage,
    configWrite: error.configWrite, apply: error.apply };
  const configWrite = (error as { configWrite?: unknown })?.configWrite === 'succeeded' ? 'succeeded' : configWriteStateForError(error);
  if (error instanceof CommanderError) {
    return {
      code: 'invalidArguments',
      message: 'error: invalid config mutation arguments',
      configWrite,
    };
  }
  const message = catalogPublicationFailure({
    error,
    env,
    sensitiveRoots: [cwd],
  }).message;
  if (message.includes('Usage:')) return { code: 'invalidArguments', message, configWrite };
  const generationCode = catalogGenerationErrorCode(error);
  if (generationCode === 'catalogGenerationUnavailable'
    || generationCode === 'catalogGenerationSourceMissing') {
    return { code: 'catalogSourceUnavailable', message, configWrite };
  }
  if (generationCode !== 'catalogGenerationFailed') return { code: generationCode, message, configWrite };
  const explicitCode = (error as { code?: unknown })?.code;
  if (typeof explicitCode === 'string' && /^[A-Za-z][A-Za-z0-9]*$/u.test(explicitCode)) {
    return { code: explicitCode, message, configWrite };
  }
  if (message.includes('legacyStateUnsupported')) return { code: 'legacyStateUnsupported', message, configWrite };
  if (message.includes('sourceChanged')) return { code: 'sourceChanged', message, configWrite };
  if (message.includes('sourceMissing')) return { code: 'sourceMissing', message, configWrite };
  if (message.startsWith('Cannot resolve required catalog sources:')) {
    return { code: 'catalogSourceUnavailable', message, configWrite };
  }
  const prefix = message.match(/^([A-Za-z][A-Za-z0-9]*):/u)?.[1];
  return { code: prefix ?? 'configMutationFailed', message, configWrite };
}

async function writeConfigMutationFailureReceipt(
  write: (text: string) => void,
  request: PreparsedConfigMutationJsonRequest,
  failure: Awaited<ReturnType<typeof configMutationFailure>>,
): Promise<void> {
  const { buildConfigMutationReceipt } = await import('./utils/plugin-config-write.js');
  const { parsePluginId } = await import('./utils/multi-source-catalog.js');
  let plugin: string | undefined;
  try {
    if (request.plugin) {
      parsePluginId(request.plugin);
      plugin = request.plugin;
    }
  } catch {
    // Do not echo an invalid selector from raw argv in an early failure receipt.
  }
  writeJsonReceipt(write, buildConfigMutationReceipt(request.command, {
    ok: false,
    overallState: failure.apply ? 'partial' : 'failed',
    configWrite: failure.configWrite,
    ...(failure.apply ? { apply: failure.apply } : {}),
    ...(plugin ? { plugin } : {}),
    errors: [{ code: failure.code, message: failure.message }],
  }));
}

async function runAuthoringScript(options: {
  scriptName: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  io: CliIo;
  interruption?: PublicCommandInterruption;
}): Promise<number> {
  const { defaultPluginProcessRunner } = await import('./utils/plugin-scripts.js');
  const scriptPath = path.join(
    resolveCliPackageRoot(),
    'dist',
    'authoring',
    'scripts',
    options.scriptName,
  );
  try {
    const result = await defaultPluginProcessRunner.run({ command: process.execPath, args: [scriptPath, ...options.args], cwd: options.cwd, env: options.env }, {
      // Authoring has no CLI timeout option. Keep the largest Node timer while
      // using the existing process-tree cleanup contract for interruption.
      timeoutMs: 2_147_483_647, signal: options.interruption?.signal, maxStdoutBytes: 32 * 1024 * 1024,
    });
    options.io.stdout(result.stdout);
    options.io.stderr(result.stderr);
    return result.exitCode ?? 1;
  } catch (error) {
    if (options.interruption?.signal.aborted && error !== options.interruption.signal.reason) options.interruption.cleanupFailed = true;
    if (options.interruption?.signal.aborted && ['init-plugin.mjs', 'add-skill.mjs', 'remove-plugin.mjs'].includes(options.scriptName)) {
      throw Object.assign(new Error('The authoring command was interrupted after execution started.'), { code: 'operationInterrupted', authoringChanges: 'unknown' });
    }
    throw error;
  }
}

function toCliDiagnosticsOptions(
  commandName: string,
  rawOptions: RawDiagnosticsOptions,
  runtimeDiagnostics: CommandDiagnosticsInput | undefined,
): CommandDiagnosticsInput {
  return {
    ...runtimeDiagnostics,
    commandName,
    verbose: runtimeDiagnostics?.verbose === true || rawOptions.verbose === true,
    debug: runtimeDiagnostics?.debug === true || rawOptions.debug === true,
    logFile: rawOptions.logFile ?? runtimeDiagnostics?.logFile,
  };
}

function isWizardAvailable(
  context: CliExecutionContext,
  rawOptions: { json?: boolean },
): boolean {
  return context.interactive && context.isTty && !context.isCi && rawOptions.json !== true;
}

async function readUtf8Stdin(stdin: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin as AsyncIterable<string | Buffer | Uint8Array>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function resolveStoredConfigResetIdentity(options: {
  selector: string;
  context: CliExecutionContext;
  scope: Scope;
}): Promise<{
  pluginName: string;
  pluginId: string;
  sourceId: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
}> {
  const { listNamespacedPluginConfigStores } = await import('./utils/plugin-config.js');
  const { parsePluginId } = await import('./utils/multi-source-catalog.js');
  const parsed = parsePluginId(options.selector);
  if (parsed.sourceId) {
    return {
      pluginName: parsed.pluginName,
      pluginId: options.selector,
      sourceId: parsed.sourceId,
    };
  }
  const matches = (await listNamespacedPluginConfigStores({
    cwd: options.context.cwd,
    env: options.context.env,
    scope: options.scope,
  })).filter((store) => store.pluginName === parsed.pluginName);
  if (matches.length === 0) {
    throw new Error(`configStoreMissing: ${options.selector} has no config in the selected store.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `configTargetAmbiguous: ${options.selector} exists in multiple source namespaces: ${matches.map((store) => store.pluginId).join(', ')}. Use a full pluginId.`,
    );
  }
  const [match] = matches;
  return {
    pluginName: match!.pluginName,
    pluginId: match!.pluginId,
    sourceId: match!.sourceId,
    sourceIdentity: match!.binding.sourceIdentity,
  };
}

async function resolveStoredOnlyConfigIdentity(options: {
  selector: string;
  context: CliExecutionContext;
}): Promise<{
  pluginName: string;
  pluginId: string;
  sourceId: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
}> {
  const { listNamespacedPluginConfigStores } = await import('./utils/plugin-config.js');
  const { parsePluginId, withResolvedMultiSourceCatalog } = await import('./utils/multi-source-catalog.js');
  const parsed = parsePluginId(options.selector);
  if (!parsed.sourceId) throw new Error(`Plugin "${options.selector}" is not a qualified stored config target.`);
  const stores = (await listNamespacedPluginConfigStores({
    cwd: options.context.cwd, env: options.context.env, scope: 'user',
  })).filter((store) => store.pluginId === options.selector);
  if (stores.length === 0) throw new Error(`Plugin "${options.selector}" does not have a namespaced config store.`);
  const sourceBindings = stores.flatMap((store) => store.binding.kind === 'source'
    ? [store.binding.sourceIdentity] : []);
  if (new Set(sourceBindings).size > 1) {
    throw new Error(`identityMismatch: ${options.selector} config stores have different bindings.`);
  }
  const currentSource = await withResolvedMultiSourceCatalog({
    cliVersion: resolveCliVersion(),
    sourceIds: [parsed.sourceId],
    env: options.context.env,
    consume: async (catalog) => {
      const source = catalog.sources.find((entry) => entry.sourceId === parsed.sourceId);
      if (!source?.resolution) {
        throw source?.error ?? new Error(`Catalog source "${parsed.sourceId}" is unavailable.`);
      }
      return {
        sourceIdentity: source.resolution.sourceIdentity,
        logicalIdentity: source.resolution.logicalIdentity,
      };
    },
  });
  if (sourceBindings[0] && sourceBindings[0] !== currentSource.sourceIdentity) {
    throw new Error(`identityMismatch: ${options.selector} user config does not match the current source identity.`);
  }
  return {
    pluginName: parsed.pluginName,
    pluginId: options.selector,
    sourceId: parsed.sourceId,
    sourceIdentity: currentSource.sourceIdentity,
    logicalIdentity: currentSource.logicalIdentity,
  };
}

async function resolveMultiSourceConfigRead(options: {
  selector: string;
  key?: string;
  schemaOnly?: boolean;
  rawOptions: RawConfigOptions;
  context: CliExecutionContext;
}): Promise<{
  pluginName: string;
  pluginId: string;
  sourceId: string;
  sourceIdentity?: string;
  result: Awaited<ReturnType<typeof resolveConfigRead>>;
}> {
  const { findConfigFieldEntry, resolveConfigRead } = await import('./utils/plugin-config.js');
  const { assertCatalogSourceReferencesSupported, inventoryLegacyConfigReferences } = await import('./utils/catalog-source-references.js');
  const { withResolvedCatalogPlugin } = await import('./utils/multi-source-catalog.js');
  if (!options.schemaOnly) {
    const inventory = await inventoryLegacyConfigReferences({
      cwd: options.context.cwd,
      env: options.context.env,
      scope: options.rawOptions.context === 'project' ? 'project' : 'user',
    });
    assertCatalogSourceReferencesSupported(inventory);
  }
  return withResolvedCatalogPlugin({
    selector: options.selector,
    cliVersion: resolveCliVersion(),
    env: options.context.env,
    consume: async ({ pluginId, source, plugin }) => {
      const { assertPluginConfigPlatform } = await import('./utils/config-platforms.js');
      assertPluginConfigPlatform(plugin.manifest, options.rawOptions.platform as PlatformTarget | undefined);
      const result = await resolveConfigRead({
        schemaOnly: options.schemaOnly,
        pluginName: plugin.manifest.name,
        plugin,
        scope: options.rawOptions.context === 'project' ? 'project' : 'user',
        platform: options.rawOptions.platform as PlatformTarget | undefined,
        cwd: options.context.cwd,
        env: options.context.env,
      });
      if (options.key !== undefined) {
        const field = findConfigFieldEntry(result.fields, options.key);
        if (!field && compilePluginConfigDefinition(plugin.manifest.config,
          options.rawOptions.platform as PlatformTarget | undefined).fields[options.key] === undefined) {
          throw new Error(`Unknown config key "${options.key}".`);
        }
        if (field) result.fields = [field];
      }
      return {
        pluginName: plugin.manifest.name,
        pluginId,
        sourceId: source.sourceId,
        sourceIdentity: source.sourceIdentity,
        result,
      };
    },
  }).catch(async (error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('does not exist in the required catalog source set')) throw error;
    const stored = await resolveStoredOnlyConfigIdentity({
      selector: options.selector,
      context: options.context,
    });
    const result = await resolveConfigRead({
      schemaOnly: options.schemaOnly,
      sourceId: stored.sourceId,
      sourceIdentity: stored.sourceIdentity,
      logicalIdentity: stored.logicalIdentity,
      pluginName: stored.pluginName,
      plugin: null,
      scope: options.rawOptions.context === 'project' ? 'project' : 'user',
        platform: options.rawOptions.platform as PlatformTarget | undefined,
      cwd: options.context.cwd,
      env: options.context.env,
    });
    if (options.key !== undefined) {
      const field = findConfigFieldEntry(result.fields, options.key);
      if (!field) throw new Error(`Unknown config key "${options.key}".`);
      result.fields = [field];
    }
    return { ...stored, result };
  });
}

interface RawRecoveryOptions extends RawDiagnosticsOptions {
  context?: string;
  apply?: boolean;
  none?: boolean;
  rebuild?: boolean;
  all?: boolean;
  check?: boolean;
  refresh?: boolean;
  scope?: string;
  target?: string[] | string;
  scriptTimeout?: string;
  json?: boolean;
  force?: boolean;
  deleteConfig?: boolean;
  yes?: boolean;
}

async function renderRecoveryReceipt(write: (text: string) => void, value: RecoveryReceipt): Promise<void> {
  const { describeNativeToolClosure } = await import('./utils/native-tool-review.js');
  writeLine(write, `${value.command} [${value.scope}]: ${value.ok ? 'ok' : 'failed'}`);
  writeLine(write, `需求：${value.intent.roots?.join('、') || (value.intent.roots === null ? '不可读' : '无')}`);
  writeLine(write, `本机工具：${value.selection.agents.join('、') || '未配置'}`);
  writeLine(write, `变化：声明 ${value.declarationChanged ? '已保存' : '无'}；偏好 ${value.preferencesChanged ? '已保存' : '无'}；配置 ${value.configChanged ? '已保存' : '无'}；输出 ${value.outputsMayHaveChanged ? '可能已变更' : '无'}`);
  for (const target of value.targetResults) {
    writeLine(write, `${target.pluginId} / ${target.agent} [${target.scope}]: ${target.execution}; ${target.content ?? target.observation}`);
  }
  for (const result of value.commandResults ?? []) {
    writeLine(write, `托管命令 ${result.selector} [${result.packageId}] ${result.action} / ${result.availability} (${result.state})`);
  }
  for (const change of value.nativeToolChanges ?? []) {
    for (const phase of ['before', 'after'] as const) {
      const closure = change[phase];
      if (closure) for (const description of describeNativeToolClosure(closure)) {
        writeLine(write, `原生工具 ${change.producer.sourceId}/${change.producer.pluginName} ${phase}: ${description}`);
      }
    }
  }
  const diagnostics = new Map([...value.blockers, ...value.errors,
    ...value.targetResults.flatMap((target) => target.blockers),
    ...(value.commandResults ?? []).flatMap((result) => result.errors),
  ].map((item) => [`${item.code}:${item.message}`, item]));
  for (const item of diagnostics.values()) writeLine(write, `${item.code}: ${item.message}`);
  for (const action of value.recoveryActions) writeLine(write, action);
}

function recoveryRuntime(
  context: CliExecutionContext,
  rawOptions: RawRecoveryOptions,
  directCli: boolean,
) {
  return {
    ...context,
    directCli,
    preApplyConfirmed: rawOptions.yes === true,
  };
}

function parseBareConsoleOptions(
  argv: string[],
): RawDiagnosticsOptions | null {
  if (argv.length === 0) {
    return {};
  }

  const parsed: RawDiagnosticsOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token) {
      continue;
    }
    if (token === '--help' || token === '-h' || token === '--version' || token === '-V') {
      return null;
    }
    if (token === '--no-color' || token === '--no-progress') {
      parsed[token === '--no-color' ? 'color' : 'progress'] = false;
      continue;
    }
    if (token === '-v' || token === '--verbose') {
      parsed.verbose = true;
      continue;
    }
    if (token === '-D' || token === '--debug') {
      parsed.debug = true;
      continue;
    }
    if (token === '--log-file') {
      parsed.logFile = readBareConsoleOptionValue(argv[index + 1], '--log-file <path>');
      index += 1;
      continue;
    }
    if (token.startsWith('--log-file=')) {
      parsed.logFile = readBareConsoleOptionValue(
        token.slice('--log-file='.length),
        '--log-file <path>',
      );
      continue;
    }
    return null;
  }

  return parsed;
}

function readBareConsoleOptionValue(
  value: string | undefined,
  option: string,
): string {
  if (!value || value.startsWith('-')) {
    throw new Error(`option '${option}' argument missing`);
  }
  return value;
}

async function runActionWithContext<T>(
  context: CliExecutionContext,
  action: () => Promise<T>,
): Promise<T> {
  await emitCommandEvent(context, {
    type: 'command:start',
    data: {
      cwd: context.cwd,
      verbose: context.diagnostics.verbose,
      debug: context.diagnostics.debug,
      logFile: context.diagnostics.logFile,
    },
  });
  try {
    const result = await action();
    await emitCommandEvent(context, { type: 'command:success' });
    await Promise.allSettled([
      Promise.resolve().then(() => context.debugLogger.flush?.()),
    ]);
    if (context.diagnostics.debug && context.debugLogger.logFile) {
      writeLine(context.io.stderr, `Debug log: ${context.debugLogger.logFile}`);
    }
    return result;
  } catch (error) {
    const { WizardExecutionError } = await import('./commands/wizard.js');
    if (error instanceof WizardExecutionError) {
      const diagnostic = error.diagnostic;
      await Promise.allSettled([
        Promise.resolve().then(() => context.reporter.event({
          type: 'command:error',
          commandName: context.diagnostics.commandName,
          message: error.message,
          data: { name: error.name },
        })),
        Promise.resolve().then(() => context.debugLogger.log(redactValue({
          type: 'command:error',
          commandName: context.diagnostics.commandName,
          message: diagnostic instanceof Error ? diagnostic.message : error.message,
          data: diagnostic instanceof Error
            ? { name: diagnostic.name, stack: diagnostic.stack }
            : { result: diagnostic },
        }) as Parameters<typeof context.debugLogger.log>[0])),
      ]);
    } else {
      await emitCommandEvent(context, {
        type: 'command:error',
        message: error instanceof Error ? error.message : String(error),
        data: error instanceof Error
          ? {
              name: error.name,
              stack: error.stack,
            }
          : undefined,
      });
    }
    await Promise.allSettled([
      Promise.resolve().then(() => context.debugLogger.flush?.()),
    ]);
    if (context.diagnostics.debug && context.debugLogger.logFile) {
      writeLine(context.io.stderr, `Debug log: ${context.debugLogger.logFile}`);
    }
    throw error;
  }
}

function writeJsonReceipt(write: (text: string) => void, payload: unknown): void {
  const sink = receiptSinks.get(write);
  if (sink) sink(payload);
  else writeLine(write, JSON.stringify(payload, null, 2));
}

function writeConfigApplyNotice(
  write: (text: string) => void,
  receipt: {
    plugin: string;
    overallState: RebuildReceiptOverallState;
    apply: import('./types.js').ConfigApplyResult;
    warnings: string[];
  },
): void {
  const sanitizeMessage = (message: string): string => redactString(message)
    .replace(/https?:\/\/\S+/giu, '[REDACTED URL]')
    .replace(/file:\/\/\S+/giu, '[REDACTED PATH]')
    .replace(/(?:file:\/\/)?(?:\/[\w.@+-]+){2,}/gu, '[REDACTED PATH]')
    .replace(/[A-Za-z]:\\(?:[^\s\\]+\\)+[^\s\\]*/gu, '[REDACTED PATH]');
  const writeTargetFailures = (): void => {
    for (const entry of receipt.apply.targetResults.filter((target) =>
      target.state === 'failed' || target.state === 'skipped')) {
      const reason = entry.message
        ? `${entry.errorCode ? `[${entry.errorCode}] ` : ''}${sanitizeMessage(entry.message)}`
        : entry.errorCode
          ? `失败原因：${entry.errorCode}。`
          : '未提供安全失败原因。';
      const command = `aw plugin sync ${receipt.plugin} --rebuild --target ${entry.target.platform} --context ${entry.target.scope}`;
      const recovery = entry.partialDelivery
        ? ' 部分输出已验证。请检查尚未完成的输出后再重新准备应用。'
        : entry.errorCode === 'invalidConfig'
        ? ` 请修复无效配置后运行 ${command}。`
        : entry.errorCode === 'preApplyAuthorizationRequired'
          || entry.errorCode === 'sharedNativeConfigApplyConfirmationRequired'
          || entry.errorCode === 'sharedNativeImpactAuthorizationRequired'
          ? ` 请运行 ${command} --yes 重试。`
          : entry.state === 'failed'
            ? ` 请在解决失败原因后运行 ${command}。`
            : '';
      writeLine(write, `${entry.target.platform}/${entry.target.scope}：${reason}${recovery}`);
    }
  };
  const targetResults = receipt.apply.targetResults;
  if (receipt.apply.state === 'skipped') {
    const message = receipt.apply.reason === 'noConfigChange'
      ? '配置内容没有变化，因此没有刷新输出。'
      : receipt.apply.reason === 'noEffectiveConfigChange'
        ? '配置存储已更新，但有效配置没有变化，因此没有刷新输出。'
      : receipt.apply.reason === 'notRequested'
        ? '配置已保存，但未请求应用配置。'
        : '配置已保存。当前没有可见的 AW 安装目标，因此没有应用配置。';
    writeLine(write, message);
  } else if (receipt.apply.state === 'unavailable') {
    const fallbackMessages: Record<typeof receipt.apply.reason, string> = {
      invalidConfig: '可见目标的有效配置无效。',
      schemaUnavailable: '配置 schema 不可用。',
      sourceUnavailable: '插件来源不可用。',
      effectiveConfigUnavailable: '无法读取有效配置。',
      targetDiscoveryFailed: '无法发现可应用配置的目标。',
    };
    const detail = receipt.apply.error
      ? `${receipt.apply.error.code}：${sanitizeMessage(receipt.apply.error.message)}`
      : `${receipt.apply.reason}：${fallbackMessages[receipt.apply.reason]}`;
    const recovery = receipt.apply.reason === 'invalidConfig'
      ? '请修复无效配置，再运行 aw plugin sync <source/plugin>。'
      : receipt.apply.reason === 'effectiveConfigUnavailable'
        ? '请修复配置，再运行 aw plugin sync <source/plugin>。'
        : receipt.apply.reason === 'schemaUnavailable' || receipt.apply.reason === 'sourceUnavailable'
          ? '请修复插件来源或配置，再运行 aw plugin sync <source/plugin>。'
          : '请修复来源或配置，再运行 aw plugin sync <source/plugin>。';
    writeLine(write, `配置已保存，但当前无法应用配置。${detail} ${recovery}`);
    writeTargetFailures();
  } else {
    const completed = targetResults.filter((entry) => entry.state === 'completed').length;
    const partiallyDelivered = targetResults.filter((entry) => entry.partialDelivery).length;
    const failed = targetResults.filter((entry) => entry.state === 'failed' && !entry.partialDelivery).length;
    const skipped = targetResults.filter((entry) => entry.state === 'skipped').length;
    const partialSummary = partiallyDelivered > 0 ? `部分完成 ${partiallyDelivered} 个；` : '';
    writeLine(write, `配置已保存。已刷新 ${completed} 个当前可见目标；${partialSummary}失败 ${failed} 个；跳过 ${skipped} 个。`);
    writeTargetFailures();
  }
  if (receipt.apply.state !== 'skipped') for (const entry of receipt.apply.commandResults ?? []) {
    writeLine(write, `托管命令 ${entry.selector} [${entry.packageId}] ${entry.action} / ${entry.availability} (${entry.state})`);
    for (const error of entry.errors) writeLine(write, `[${error.code}] ${sanitizeMessage(error.message)}`);
    for (const action of entry.recoveryActions) writeLine(write, action);
  }
  writeWarnings(write, receipt.warnings);
}

function renderConfigFieldState(field: ConfigFieldEntry): string {
  if (field.valueState === 'invalid') {
    return 'invalid-config';
  }
  return field.valueState;
}

async function writeConfigReadHuman(
  write: (text: string) => void,
  resolved: Awaited<ReturnType<typeof resolveConfigRead>>,
  pluginName: string,
): Promise<void> {
  const { formatPluginConfigSetRecoveryCommand, renderPluginConfigValueForDisplay } = await import('./utils/plugin-config.js');
  for (const field of resolved.fields) {
    const effectiveValue = field.effectiveValue === null
      ? '<unset>'
      : renderPluginConfigValueForDisplay(field.effectiveValue);
    const source = field.sourceLayer ?? 'none';
    writeLine(write, `${field.key}: ${renderConfigFieldState(field)} (source=${source}, effective=${effectiveValue})`);
    if (field.storedValue !== undefined && field.storedSourceLayer) {
      writeLine(
        write,
        `  stored=${field.storedSourceLayer} ${renderPluginConfigValueForDisplay(field.storedValue)}`,
      );
    }
    if (field.kind === 'manifest' && field.valueState === 'invalid') {
      const context = resolved.context ?? 'user';
      const definition = resolved.fieldDefinitions?.[field.key];
      if (definition) {
        writeLine(write, `  ${formatPluginConfigSetRecoveryCommand(
          pluginName,
          field.key,
          definition,
          context,
          resolved.platform,
        )}`);
      }
      const profileOptions = ` --context ${context}${resolved.platform ? ` --platform ${resolved.platform}` : ''}`;
      writeLine(write, `  aw plugin config unset ${pluginName} ${field.key}${profileOptions}`);
      writeLine(write, `  aw plugin config reset ${pluginName}${profileOptions} --yes`);
    }
  }
}

export function buildProgram(options: CliRuntimeOptions = {}, legacyDiagnosticSink?: CliIo['stderr']): Command {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const commandExitState = { exitCode: 0 };
  const io = {
    ...createDefaultIo(),
    ...options.io,
  };
  // Direct buildProgram consumers keep the legacy stderr output. runCli
  // captures these receipt diagnostics separately from ordinary verbose logs.
  const writeLegacyDiagnostic = legacyDiagnosticSink ?? io.stderr;

  const createActionContext = (
    commandName: string,
    rawOptions: RawDiagnosticsOptions,
  ): CliExecutionContext =>
    createCliExecutionContext({
      ...options,
      cwd,
      env,
      io,
      interactive: false,
      reporter: options.reporter ?? createNoopReporter(),
      diagnostics: toCliDiagnosticsOptions(commandName, rawOptions, options.diagnostics),
    });

  if (io.result) receiptSinks.set(io.stdout, io.result);
  // All command metadata is registered before presentation flags are
  // resolved. Actions import their implementations when invoked.
  const cliVersion = resolveCliVersion();
  const program = new Command().enablePositionalOptions();
  program
    .name('aw')
    .description('Agent workflow marketplace installer')
    .version(cliVersion, '-V, --version', 'output the current aw cli version')
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.stdout(text),
      writeErr: (text) => writeLegacyDiagnostic(text),
      outputError: (text, write) => write(text),
    });

  const dev = program.command('dev').description('Create, validate, build, and publish author sources');
  const devPlugin = dev.command('plugin').description('Manage plugin source code');
  const plugin = program
    .command('plugin')
    .description('Manage plugin demand, outputs, configuration, and author sources');

  registerManagedCommandCli(
    program,
    (rawOptions = {}, commandName = 'command') => createActionContext(commandName, rawOptions),
    {
      cliEntry: fileURLToPath(import.meta.url),
      cliVersion,
      runAction: runActionWithContext,
    },
    (code) => { commandExitState.exitCode = code; },
  );

  const self = program
    .command('self')
    .description('Describe and check this AW executable');

  self
    .command('describe')
    .description('Describe implemented AW capabilities')
    .requiredOption('--json', 'emit one machine-readable JSON object')
    .action(async () => {
      const { describeCurrentAw } = await import('./commands/aw-capabilities.js');
      writeJsonReceipt(io.stdout, describeCurrentAw(resolveCliVersion()));
    });

  self
    .command('check')
    .description('Check nearby plugin requirements against this AW executable')
    .option('--from <path>', 'start discovery from this file or directory')
    .requiredOption('--json', 'emit one machine-readable JSON object')
    .action(async (rawOptions: { from?: string }) => {
      const { checkCurrentAw } = await import('./commands/aw-capabilities.js');
      const result = await checkCurrentAw({
        awVersion: resolveCliVersion(),
        from: path.resolve(cwd, rawOptions.from ?? '.'),
      });
      writeJsonReceipt(io.stdout, result);
      commandExitState.exitCode = result.ok ? 0 : 1;
    });

  devPlugin
    .command('capabilities')
    .description('Show the current plugin manifest authoring surface')
    .option('--surface <surface>', 'manifest | build-config | extensions | mcp | config | pre-apply | artifacts | platform-components | platform-capabilities | hook-handlers | managed-commands | native-tools')
    .option('--json', 'emit one machine-readable JSON object', false)
    .action((rawOptions: { surface?: string; json?: boolean }) => {
      try {
        const surface = rawOptions.surface === undefined
          ? undefined
          : parsePluginCapabilitySurface(rawOptions.surface);
        const result = getPluginCapabilitiesResult({
          awVersion: resolveCliVersion(),
          ...(surface ? { surface } : {}),
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, result);
        else for (const line of renderPluginCapabilities(result)) writeLine(io.stdout, line);
      } catch (error) {
        writeLine(io.stderr, error instanceof Error ? error.message : String(error));
        commandExitState.exitCode = 1;
      }
    });

  devPlugin
    .command('requirements')
    .description('Inspect or update effective AW capabilities required by a plugin')
    .argument('<plugin-directory>', 'plugin source directory')
    .option('--workspace-root <root>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)')
    .option('--add <capability>', 'add one declared AW capability')
    .option('--remove <capability>', 'remove one declared AW capability')
    .requiredOption('--json', 'emit one machine-readable JSON object')
    .action(async (pluginDirectory: string, rawOptions: {
      workspaceRoot?: string;
      add?: string;
      remove?: string;
    }) => {
      const { CatalogWorkspaceMissingError } = await import('./commands/catalog-workspace-resolution.js');
      const { inspectPluginRequirements } = await import('./commands/aw-capabilities.js');
      try {
        const result = await inspectPluginRequirements({
          pluginDirectory,
          ...(rawOptions.workspaceRoot ? { workspaceRoot: rawOptions.workspaceRoot } : {}),
          ...(rawOptions.add ? { add: rawOptions.add } : {}),
          ...(rawOptions.remove ? { remove: rawOptions.remove } : {}),
          cwd,
        });
        writeJsonReceipt(io.stdout, result);
        if (result.observations.some((observation) => observation.blocking)) {
          commandExitState.exitCode = 1;
        }
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        writeJsonReceipt(io.stdout, {
          schemaVersion: 1,
          command: 'plugin:requirements',
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        commandExitState.exitCode = 1;
      }
    });

  const skill = dev
    .command('skill')
    .description('Install, materialize, or validate Agent Skills');

  const skillEval = dev
    .command('eval')
    .description('Prepare or diagnose deterministic Agent Skill Eval inputs');

  skillEval
    .command('check')
    .description('Inspect Agent Skill Eval provider readiness without model execution')
    .requiredOption('--json', 'emit one provider doctor JSON object')
    .action(async () => {
      const { doctorEvalProviders } = await import('@lesliechan721/agent-skill-eval');
      try {
        writeJsonReceipt(io.stdout, await doctorEvalProviders({
          sourceEnv: env,
        }));
      } catch (error) {
        writeJsonReceipt(io.stdout, {
          ok: false,
          error: redactString(error instanceof Error ? error.message : String(error)),
        });
        commandExitState.exitCode = 1;
      }
    });

  skillEval
    .command('prepare')
    .description('Prepare one complete Agent Skill Eval input directory')
    .argument('<plugin>', 'canonical Workspace plugin name')
    .argument('<skill>', 'owner Skill name')
    .option('--suite <suite>', 'Eval suite ID')
    .option('--profile <profile>', 'Eval profile ID')
    .option('--config-file <path>', 'non-sensitive plugin config overrides for the Eval profile')
    .option('--workspace-root <root>', 'Catalog Workspace root')
    .option('--split <split>', 'case split filter')
    .option('--case <id>', 'case ID filter')
    .option('--runs <count>', 'runs per selected case')
    .option('--timeout-ms <milliseconds>', 'timeout for each provider attempt')
    .option('--baseline <mode>', 'append without-skill comparison')
    .option('--previous-version <runtime-skill-root>', 'append a previous-version comparison')
    .option('--keep-workspace', 'retain the preparation materialization workspace', false)
    .requiredOption('--output <spec-directory>', 'new EvalSpec directory')
    .requiredOption('--json', 'emit one preparation receipt JSON object')
    .action(async (pluginName: string, skillName: string, rawOptions: {
      suite?: string;
      profile?: string;
      configFile?: string;
      workspaceRoot?: string;
      split?: string;
      case?: string;
      runs?: string;
      timeoutMs?: string;
      baseline?: string;
      previousVersion?: string;
      keepWorkspace?: boolean;
      output: string;
    }) => {
      const { CatalogWorkspaceMissingError, resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
      const { prepareSkillEval } = await import('./commands/skill-eval.js');
      try {
        const workspace = await resolveCatalogWorkspaceRoot({
          cwd,
          ...(rawOptions.workspaceRoot === undefined ? {} : { explicitRoot: rawOptions.workspaceRoot }),
          mode: 'existing',
          env,
        });
        const runs = rawOptions.runs === undefined
          ? undefined
          : (/^[1-9][0-9]*$/u.test(rawOptions.runs) ? Number(rawOptions.runs) : Number.NaN);
        const timeoutMs = rawOptions.timeoutMs === undefined
          ? undefined
          : (/^[1-9][0-9]*$/u.test(rawOptions.timeoutMs) ? Number(rawOptions.timeoutMs) : Number.NaN);
        const receipt = await prepareSkillEval({
          workspaceRoot: workspace.workspaceRoot,
          workspaceRootResolvedFrom: workspace.workspaceRootResolvedFrom,
          pluginName,
          skillName,
          ...(rawOptions.suite === undefined ? {} : { suiteId: rawOptions.suite }),
          ...(rawOptions.profile === undefined ? {} : { profileId: rawOptions.profile }),
          ...(rawOptions.configFile === undefined ? {} : { configFile: path.resolve(cwd, rawOptions.configFile) }),
          output: rawOptions.output,
          cwd,
          env,
          ...(rawOptions.split === undefined ? {} : { split: rawOptions.split }),
          ...(rawOptions.case === undefined ? {} : { caseId: rawOptions.case }),
          ...(runs === undefined ? {} : { runs }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(rawOptions.baseline === undefined ? {} : {
            baseline: rawOptions.baseline as 'without-skill',
          }),
          ...(rawOptions.previousVersion === undefined ? {} : {
            previousVersion: rawOptions.previousVersion,
          }),
          ...(rawOptions.keepWorkspace === true ? { keepWorkspace: true } : {}),
        });
        writeJsonReceipt(io.stdout, receipt);
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        writeJsonReceipt(io.stdout, {
          schemaVersion: 1,
          command: 'skill:eval:prepare',
          ok: false,
          errors: [{
            code: 'evalPreparationFailed',
            message: redactString(error instanceof Error ? error.message : String(error)),
          }],
        });
        commandExitState.exitCode = 1;
      }
    });

  const review = dev
    .command('review')
    .description('Inspect and prepare Skill review materializations');

  review
    .command('inspect')
    .description('Inspect current AW Review source and materialization facts')
    .argument('<target>', 'Catalog Workspace, Plugin, or source Skill path')
    .addOption(strictValueOption('--workspace-root <root>', 'explicit Catalog Workspace root'))
    .option(
      '--skill <name>',
      'select one declared Skill',
      collectUniqueOption,
      [],
    )
    .addOption(strictValueOption(
      '--platform <platform>',
      'select a canonical platform target',
      PLATFORM_TARGETS,
    ))
    .addOption(strictValueOption(
      '--scope <scope>',
      'select user or project scope',
      ['user', 'project'],
    ))
    .addOption(strictValueOption('--config <file>', 'review config JSON file'))
    .option(
      '--materialization <receipt>',
      'validate one aw-source-binding receipt',
      collectUniqueOption,
      [],
    )
    .addOption(strictValueOption(
      '--view <view>',
      'select the review navigation view',
      ['review'],
    ).default('review'))
    .option('--json', 'emit one Review inspection JSON object', false)
    .action(async (target: string, rawOptions: {
      workspaceRoot?: string;
      skill: string[];
      platform?: ReviewInspectionPlatform;
      scope?: Scope;
      config?: string;
      materialization: string[];
      view: ReviewInspectionView;
      json: boolean;
    }) => {
      const {
        createReviewInspectionFailure,
        getReviewInspectionExitCode,
        inspectReviewTarget,
      } = await import('./commands/review-inspection.js');
      try {
        const receipt = await inspectReviewTarget({
          cwd,
          target,
          ...(rawOptions.workspaceRoot === undefined
            ? {}
            : { workspaceRoot: rawOptions.workspaceRoot }),
          skills: rawOptions.skill,
          ...(rawOptions.platform === undefined ? {} : { platform: rawOptions.platform }),
          ...(rawOptions.scope === undefined ? {} : { scope: rawOptions.scope }),
          ...(rawOptions.config === undefined ? {} : { configFile: rawOptions.config }),
          materializations: [...new Set(rawOptions.materialization
            .map((entry) => path.resolve(cwd, entry)))],
          view: rawOptions.view,
          env,
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, receipt);
        else renderReviewInspection(io.stdout, receipt);
        commandExitState.exitCode = 0;
      } catch (error) {
        const receipt = createReviewInspectionFailure(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, receipt);
        else renderReviewInspection(io.stdout, receipt);
        commandExitState.exitCode = getReviewInspectionExitCode(error);
      }
    });

  review
    .command('prepare')
    .description('Prepare deterministic Skill finals for AW Review')
    .argument('<target>', 'Plugin or source Skill path')
    .addOption(strictValueOption('--workspace-root <root>', 'explicit Catalog Workspace root'))
    .option(
      '--skill <name>',
      'select one declared Skill',
      collectUniqueOption,
      [],
    )
    .addOption(strictValueOption(
      '--platform <platform>',
      'select a canonical platform target',
      PLATFORM_TARGETS,
    ).makeOptionMandatory())
    .addOption(strictValueOption(
      '--scope <scope>',
      'select user or project scope',
      ['user', 'project'],
    ).makeOptionMandatory())
    .addOption(strictValueOption('--config <file>', 'review config JSON file'))
    .addOption(strictValueOption('--out <new-dir>', 'new output directory').makeOptionMandatory())
    .option('--json', 'emit one Review preparation JSON object', false)
    .action(async (target: string, rawOptions: {
      workspaceRoot?: string;
      skill: string[];
      platform: ReviewInspectionPlatform;
      scope: Scope;
      config?: string;
      out: string;
      json: boolean;
    }) => {
      const { prepareReviewTarget } = await import('./commands/review-preparation.js');
      const result = await prepareReviewTarget({
        cwd,
        target,
        ...(rawOptions.workspaceRoot === undefined
          ? {}
          : { workspaceRoot: rawOptions.workspaceRoot }),
        skills: rawOptions.skill,
        platform: rawOptions.platform,
        scope: rawOptions.scope,
        ...(rawOptions.config === undefined ? {} : { configFile: rawOptions.config }),
        out: rawOptions.out,
        env,
      });
      if (rawOptions.json) writeJsonReceipt(io.stdout, result.receipt);
      else renderReviewPreparation(io.stdout, result.receipt);
      commandExitState.exitCode = result.exitCode;
    });

  skill
    .command('export')
    .description('Write portable Skills to a safe output directory')
    .argument('<plugin>', 'plugin or source/plugin selector')
    .addOption(strictValueOption('--platform <target>', 'Platform target profile', PLATFORM_TARGETS).makeOptionMandatory())
    .addOption(strictValueOption('-s, --scope <scope>', 'artifact scope', ['user', 'project']).makeOptionMandatory())
    .requiredOption('--out <dir>', 'output directory')
    .option('--skill <name...>', 'write only selected Skill names')
    .option('-j, --json', 'emit one receipt v5 JSON object', false)
    .action(async (selector: string, rawOptions: {
      scope: string;
      platform: PlatformTarget;
      out: string;
      skill?: string[];
      json?: boolean;
    }) => {
      const { materializePortableSkillsToDirectory, PortableCommandError } = await import('./portable/commands.js');
      const { AwCapabilityUnsupportedError } = await import('./commands/aw-capabilities.js');
      const context = createActionContext('skill:materialize', {});
      try {
        const receipt = await runActionWithContext(context, () =>
          materializePortableSkillsToDirectory({
            selector,
            platform: rawOptions.platform,
            scope: rawOptions.scope,
            out: rawOptions.out,
            ...(rawOptions.skill ? { requestedSkills: rawOptions.skill } : {}),
            cwd: context.cwd,
            cliVersion: resolveCliVersion(),
            env: context.env,
          }));
        if (rawOptions.json) writeJsonReceipt(io.stdout, receipt);
        else writeLine(io.stdout, `portable Skill 已写入 ${receipt.out}：${receipt.selectedSkills.length} 项。`);
      } catch (error) {
        if (!rawOptions.json) throw error;
        const capabilityError = error instanceof AwCapabilityUnsupportedError ? error : undefined;
        const code = capabilityError?.code
          ?? (error instanceof PortableCommandError
          ? error.code
          : 'portableMaterializeFailed');
        writeJsonReceipt(io.stdout, {
          receiptSchemaVersion: 5,
          command: 'skill:materialize',
          ok: false,
          plugin: { id: selector },
          scope: rawOptions.scope,
          platform: rawOptions.platform,
          out: path.resolve(context.cwd, rawOptions.out),
          selectedSkills: [],
          ...(rawOptions.skill ? { requestedSkills: rawOptions.skill } : {}),
          dependencies: [],
          configDigest: null,
          materializationDigest: null,
          outputDigest: null,
          errors: [{
            code,
            message: capabilityError?.message ?? `${code}: portable Skill 导出未执行。`,
            ...(capabilityError ? {
              plugin: capabilityError.plugin,
              missingCapabilities: capabilityError.missingCapabilities,
              availableCapabilities: capabilityError.availableCapabilities,
            } : {}),
          }],
        });
        commandExitState.exitCode = 1;
      }
    });

  devPlugin
    .command('create')
    .description('Create a new deterministic plugin scaffold')
    .addHelpText('after', [
      '',
      'During development, keep the current stable target when production content changes.',
      'Next, run `aw dev plugin validate`, `aw dev plugin test`, `aw dev plugin build`, and `aw dev catalog build`.',
      'Publish only as an explicit later step; inspect `aw dev catalog publish plan --help` first.',
      '',
    ].join('\n'))
    .argument('<plugin-name>', 'lowercase hyphen-case plugin name')
    .option('--description <text>', 'plugin description (required)')
    .option('--display-name <text>', 'human-facing plugin display name')
    .option('--short-description <text>', 'short plugin UI description')
    .option('--skill-name <name>', 'initial static Skill name')
    .option('--skill-description <text>', 'initial Skill goal and discovery description')
    .option('--skill-short-description <text>', 'initial Skill UI summary (1-64 characters)')
    .option('--skill-invocation <mode>', 'model | manual | claude-model-only (default: model)')
    .option('--version <semver>', 'initial stable plugin version (default: 0.1.0)')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--no-skills', 'create the plugin without a skills directory')
    .option('--with-mcp', 'add a minimal .mcp.json', false)
    .option('--with-config-api', 'add AW config schema and helper', false)
    .option('--with-pre-apply', 'add an idempotent Node preApply environment check', false);

  skill
    .command('create')
    .description('Add one static Skill scaffold to an existing plugin')
    .addHelpText('after', [
      '',
      'During development, keep the current stable target when production content changes.',
      'Next, run `aw dev plugin validate`, `aw dev plugin test`, `aw dev plugin build`, and `aw dev catalog build`.',
      'Publish only as an explicit later step; inspect `aw dev catalog publish plan --help` first.',
      '',
    ].join('\n'))
    .requiredOption('--plugin <name>', 'Plugin that owns the Skill')
    .option('--skill-name <name>', 'new static Skill name (required)')
    .option('--skill-description <text>', 'Skill goal and discovery description (required)')
    .option('--skill-short-description <text>', 'Skill UI summary (1-64 characters)')
    .option('--skill-invocation <mode>', 'model | manual | claude-model-only (default: model)')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)');

  devPlugin
    .command('validate')
    .description('Validate one source plugin directory')
    .argument('<plugin-directory>', 'source plugin directory')
    .option('--strict-agent-skills', 'allow only Agent Skills portable core frontmatter', false)
    .option('--claude-skill-profile <profile>', 'current (default) | minimum (Claude 2.1.88 fields)')
    .option('--version-base <git-ref>', 'production bundle comparison base (default: HEAD)')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)')
    .option('--json', 'emit one machine-readable JSON result', false);

  devPlugin
    .command('test')
    .description('Run deterministic Node tests declared by one source plugin')
    .argument('<plugin-directory>', 'source plugin directory')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)')
    .option('--native-mode <mode>', 'fixture | installed | source-candidate (default: fixture)')
    .option('--native-context <path>', 'explicit tool context JSON for fixture or source-candidate mode')
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (pluginDirectory: string, rawOptions: {
      workspaceRoot?: string;
      nativeMode?: string;
      nativeContext?: string;
      json?: boolean;
    }) => {
      const { CatalogWorkspaceMissingError, resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
      const { runPluginTestCommand } = await import('./authoring/workspace-commands.js');
      try {
        const workspace = await resolveCatalogWorkspaceRoot({
          cwd: path.resolve(cwd, pluginDirectory),
          ...(rawOptions.workspaceRoot === undefined ? {} : { explicitRoot: path.resolve(cwd, rawOptions.workspaceRoot) }),
          mode: 'existing',
        });
        commandExitState.exitCode = await runPluginTestCommand({
          ...workspace,
          pluginDirectory: path.resolve(cwd, pluginDirectory),
          nativeMode: rawOptions.nativeMode,
          nativeContext: rawOptions.nativeContext ? path.resolve(cwd, rawOptions.nativeContext) : undefined,
          json: rawOptions.json,
          io,
        });
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, { command: 'plugin:test', ok: false, errors: [{ message }] });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  devPlugin
    .command('build')
    .description('Build and inspect one source plugin bundle')
    .argument('<plugin-directory>', 'source plugin directory')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)')
    .option('--out <path>', 'output path inside the Catalog Workspace')
    .option('--force', 'replace an existing generated output', false)
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (pluginDirectory: string, rawOptions: {
      workspaceRoot?: string;
      out?: string;
      force?: boolean;
      json?: boolean;
    }) => {
      const { CatalogWorkspaceMissingError, resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
      const { runPluginBuildCommand } = await import('./authoring/workspace-commands.js');
      try {
        const workspace = await resolveCatalogWorkspaceRoot({
          cwd: path.resolve(cwd, pluginDirectory),
          ...(rawOptions.workspaceRoot === undefined ? {} : { explicitRoot: path.resolve(cwd, rawOptions.workspaceRoot) }),
          mode: 'existing',
        });
        await runPluginBuildCommand({
          ...workspace,
          pluginDirectory: path.resolve(cwd, pluginDirectory),
          out: rawOptions.out,
          force: rawOptions.force,
          json: rawOptions.json,
          io,
        });
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, { command: 'plugin:build', ok: false, errors: [{ message }] });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  skill
    .command('validate')
    .description('Validate one Agent Skill directory')
    .argument('<skill-directory>', 'Agent Skill directory')
    .option(
      '--frontmatter-profile <profile>',
      'portable-agent-skills | claude-2.1.88 | claude-current (default: portable-agent-skills)',
    )
    .option('--codex-metadata <policy>', 'required | optional | ignore (default: optional)')
    .option('--json', 'emit one machine-readable JSON result', false);

  const catalog = dev
    .command('catalog')
    .description('Build and manage catalogs');

  catalog
    .command('create')
    .description('Initialize a local AW Catalog Workspace')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor, then Git worktree root, then current directory)')
    .option('--owner-name <name>', 'catalog owner name')
    .option('--owner-url <url>', 'catalog owner URL')
    .option('--display-name <name>', 'catalog display name')
    .option('--catalog-version <version>', 'initial stable or x.y.z-beta.N catalog version (default: 0.1.0)')
    .option('--force', 'repair a matching managed Catalog Workspace scaffold', false)
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (rawOptions: {
      workspaceRoot?: string;
      ownerName?: string;
      ownerUrl?: string;
      displayName?: string;
      catalogVersion?: string;
      force?: boolean;
      json?: boolean;
    }) => {
      const { resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
      const { runCatalogInitCommand } = await import('./authoring/workspace-commands.js');
      try {
        const workspace = await resolveCatalogWorkspaceRoot({
          cwd,
          ...(rawOptions.workspaceRoot === undefined ? {} : { explicitRoot: rawOptions.workspaceRoot }),
          mode: 'initialize',
          env,
        });
        await runCatalogInitCommand({
          ...rawOptions,
          ...workspace,
          io,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, { command: 'catalog:init', ok: false, errors: [{ message }] });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  catalog
    .command('version')
    .description('Read or set the Catalog version')
    .argument('[version]', 'stable or x.y.z-beta.N catalog version')
    .option('--bump <level>', 'bump the stable SemVer base: patch, minor, or major')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (version: string | undefined, rawOptions: {
      workspaceRoot?: string;
      bump?: 'major' | 'minor' | 'patch';
      json?: boolean;
    }) => {
      const { CatalogWorkspaceMissingError, resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
      const { runCatalogVersionCommand } = await import('./authoring/workspace-commands.js');
      try {
        const workspace = await resolveCatalogWorkspaceRoot({
          cwd,
          ...(rawOptions.workspaceRoot === undefined ? {} : { explicitRoot: rawOptions.workspaceRoot }),
          mode: 'existing',
        });
        await runCatalogVersionCommand({
          ...workspace,
          version,
          bump: rawOptions.bump,
          json: rawOptions.json,
          io,
        });
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, { command: 'catalog:version', ok: false, errors: [{ message }] });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  catalog
    .command('build')
    .description('Build a deterministic development Catalog snapshot')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--out <path>', 'output path inside the Catalog Workspace')
    .option('--force', 'replace an existing generated output', false)
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (rawOptions: { workspaceRoot?: string; out?: string; force?: boolean; json?: boolean }) => {
      const { CatalogWorkspaceMissingError, resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
      const { runCatalogBuildCommand } = await import('./authoring/workspace-commands.js');
      try {
        const workspace = await resolveCatalogWorkspaceRoot({
          cwd,
          ...(rawOptions.workspaceRoot === undefined ? {} : { explicitRoot: rawOptions.workspaceRoot }),
          mode: 'existing',
        });
        await runCatalogBuildCommand({
          ...workspace,
          out: rawOptions.out,
          force: rawOptions.force,
          json: rawOptions.json,
          io,
        });
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, { command: 'catalog:build', ok: false, errors: [{ message }] });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  catalog
    .command('validate')
    .description('Validate a schema 7 Catalog snapshot')
    .argument('<snapshot-directory>', 'Catalog snapshot directory')
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (snapshotDirectory: string, rawOptions: { json?: boolean }) => {
      const { runCatalogValidateCommand } = await import('./authoring/workspace-commands.js');
      try {
        await runCatalogValidateCommand({
          snapshotDirectory: path.resolve(cwd, snapshotDirectory),
          json: rawOptions.json,
          io,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, { command: 'catalog:validate', ok: false, errors: [{ message }] });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  catalog
    .command('status')
    .description('Inspect static Catalog Workspace, snapshot, and Git facts')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--json', 'emit one machine-readable JSON status object', false)
    .action(async (rawOptions: {
      workspaceRoot?: string;
      json?: boolean;
    }) => {
      const { getCatalogStatus, renderCatalogStatus } = await import('./commands/catalog-status.js');
      const receipt = await getCatalogStatus({
        cwd,
        workspaceRoot: rawOptions.workspaceRoot,
        env,
      });
      if (rawOptions.json) writeJsonReceipt(io.stdout, receipt);
      else io.stdout(renderCatalogStatus(receipt));
      commandExitState.exitCode = receipt.ok ? 0 : 1;
    });

  const catalogPublish = catalog
    .command('publish')
    .description('Plan or apply a versioned Catalog publication');

  catalogPublish
    .command('plan')
    .description('Prepare and inspect the exact Catalog publication plan')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--remote <name>', 'Git remote (default: origin, otherwise sole remote; explicit if ambiguous)')
    .option('--branch <name>', 'dedicated Catalog branch (default: catalog)')
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (rawOptions: {
      workspaceRoot?: string;
      remote?: string;
      branch?: string;
      json?: boolean;
    }) => {
      const { CatalogWorkspaceMissingError } = await import('./commands/catalog-workspace-resolution.js');
      const { runCatalogPublishPlanCommand } = await import('./commands/catalog-publish.js');
      const { catalogPublicationFailure } = await import('./commands/catalog-publication-inspection.js');
      try {
        const result = await runCatalogPublishPlanCommand({
          cwd,
          workspaceRoot: rawOptions.workspaceRoot,
          remote: rawOptions.remote,
          branch: rawOptions.branch,
          env,
          io,
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, result);
        else {
          writeLine(io.stdout, `Workspace identity: ${result.workspaceIdentity}`);
          writeLine(io.stdout, `Source HEAD: ${result.sourceHead}`);
          writeLine(io.stdout, `Remote identity: ${result.descriptor.remote.identityDigest}`);
          writeLine(io.stdout, `Remote: ${result.remote} (${result.remoteUrl})`);
          writeLine(io.stdout, `Branch: refs/heads/${result.branch}`);
          writeLine(io.stdout, `Parent: ${result.parent ?? '<root>'}`);
          writeLine(io.stdout, `Tag: refs/tags/${result.tag}`);
          writeLine(io.stdout, `Snapshot digest: ${result.snapshotDigest}`);
          writeLine(io.stdout, `Expected commit: ${result.expectedCommit}`);
          writeLine(io.stdout, `Plan digest: ${result.planDigest}`);
        }
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const failure = catalogPublicationFailure({
          error,
          env,
          sensitiveRoots: [
            cwd,
            ...(rawOptions.workspaceRoot ? [path.resolve(cwd, rawOptions.workspaceRoot)] : []),
          ],
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, failure);
        writeLine(writeLegacyDiagnostic, failure.message);
        commandExitState.exitCode = 1;
      }
    });

  catalogPublish
    .command('apply')
    .description('Apply an authorized Catalog publication plan')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--remote <name>', 'Git remote (default: origin, otherwise sole remote; explicit if ambiguous)')
    .option('--branch <name>', 'dedicated Catalog branch (default: catalog)')
    .requiredOption('--expected-plan-digest <sha256>', 'exact plan digest returned by catalog publish plan')
    .option('-y, --yes', 'confirm publication without a prompt', false)
    .option('--json', 'emit one machine-readable JSON result', false)
    .action(async (rawOptions: {
      workspaceRoot?: string;
      remote?: string;
      branch?: string;
      expectedPlanDigest: string;
      yes?: boolean;
      json?: boolean;
    }) => {
      const { CatalogWorkspaceMissingError } = await import('./commands/catalog-workspace-resolution.js');
      const { CatalogPublicationApplyFailure, runCatalogPublishApplyCommand } = await import('./commands/catalog-publish.js');
      const { catalogPublicationFailure } = await import('./commands/catalog-publication-inspection.js');
      try {
        const context = createActionContext('catalog:publish:apply', {});
        const result = await runCatalogPublishApplyCommand({
          cwd,
          workspaceRoot: rawOptions.workspaceRoot,
          remote: rawOptions.remote,
          branch: rawOptions.branch,
          expectedPlanDigest: rawOptions.expectedPlanDigest,
          yes: rawOptions.yes,
          json: rawOptions.json,
          env,
          interactive: context.interactive,
          ...(context.prompt.confirm ? {
            confirm: async (message: string) => {
              const response = await context.prompt.confirm!({ message, defaultValue: false });
              return !response.cancelled && response.value === true;
            },
          } : {}),
          io,
        });
        if (!result) return;
        if (rawOptions.json) writeJsonReceipt(io.stdout, result);
        else {
          writeLine(io.stdout, `Published Catalog ${result.catalogVersion} to ${result.remote} (${result.pushUrl}).`);
          writeLine(io.stdout, `Branch: refs/heads/${result.branch}`);
          writeLine(io.stdout, `Tag: refs/tags/${result.tag}`);
          writeLine(io.stdout, `Commit: ${result.commit}`);
          writeLine(io.stdout, `Add it as a source: aw source add <id> --git ${result.fetchUrl} --ref refs/heads/${result.branch}`);
        }
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const failure = catalogPublicationFailure({
          error,
          env,
          sensitiveRoots: [
            cwd,
            ...(rawOptions.workspaceRoot ? [path.resolve(cwd, rawOptions.workspaceRoot)] : []),
          ],
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, { ...failure, ...(error instanceof CatalogPublicationApplyFailure ? { overallState: 'partial', ...error.outcome } : {}) });
        writeLine(writeLegacyDiagnostic, failure.message);
        commandExitState.exitCode = 1;
      }
    });

  const catalogDev = dev
    .command('source')
    .description('Manage the current Catalog Workspace development source');

  catalogDev
    .command('activate')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
    .option('--source-id <id>', 'explicit managed source ID')
    .option('--primary', 'make the development source primary', false)
    .option('--force-build', 'rebuild a current snapshot', false)
    .option('-y, --yes', 'confirm affected or unknown source references', false)
    .requiredOption('--json', 'emit one schema 2 JSON receipt')
    .action(async (rawOptions: {
      workspaceRoot?: string;
      sourceId?: string;
      primary?: boolean;
      forceBuild?: boolean;
      yes?: boolean;
    }) => {
      const { CatalogWorkspaceMissingError } = await import('./commands/catalog-workspace-resolution.js');
      const {
        activateCatalogDevSource,
        catalogDevSourceError,
        createCatalogDevFailureReceipt,
      } = await import('./commands/catalog-dev-source.js');
      try {
        const receipt = await activateCatalogDevSource({
          cwd,
          workspaceRoot: rawOptions.workspaceRoot,
          sourceId: rawOptions.sourceId,
          primary: rawOptions.primary,
          forceBuild: rawOptions.forceBuild,
          yes: rawOptions.yes,
          cliVersion: resolveCliVersion(),
          env,
        });
        writeJsonReceipt(io.stdout, receipt);
        commandExitState.exitCode = receipt.ok ? 0 : 1;
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const failure = catalogDevSourceError(error);
        writeJsonReceipt(io.stdout, createCatalogDevFailureReceipt({
          command: 'activate', cwd, workspaceRoot: rawOptions.workspaceRoot,
          sourceId: rawOptions.sourceId, ...failure,
        }));
        commandExitState.exitCode = 1;
      }
    });

  catalogDev
    .command('status')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
    .requiredOption('--json', 'emit one schema 4 JSON receipt')
    .action(async (rawOptions: { workspaceRoot?: string }) => {
      const { getCatalogDevSourceStatus } = await import('./commands/catalog-dev-source.js');
      const receipt = await getCatalogDevSourceStatus({
        cwd,
        workspaceRoot: rawOptions.workspaceRoot,
        cliVersion: resolveCliVersion(),
        env,
      });
      writeJsonReceipt(io.stdout, receipt);
      commandExitState.exitCode = receipt.ok ? 0 : 1;
    });

  catalogDev
    .command('deactivate')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
    .option('--source-id <id>', 'recover one managed source by exact ID')
    .option('--replacement-primary <id>', 'replacement when the target source is primary')
    .option('-y, --yes', 'confirm source impact or recovery by source ID', false)
    .requiredOption('--json', 'emit one schema 4 JSON receipt')
    .action(async (rawOptions: {
      workspaceRoot?: string;
      sourceId?: string;
      replacementPrimary?: string;
      yes?: boolean;
    }) => {
      const { CatalogWorkspaceMissingError } = await import('./commands/catalog-workspace-resolution.js');
      const {
        catalogDevSourceError,
        createCatalogDevFailureReceipt,
        deactivateCatalogDevSource,
      } = await import('./commands/catalog-dev-source.js');
      try {
        const receipt = await deactivateCatalogDevSource({
          cwd,
          workspaceRoot: rawOptions.workspaceRoot,
          sourceId: rawOptions.sourceId,
          replacementPrimary: rawOptions.replacementPrimary,
          yes: rawOptions.yes,
          env,
        });
        writeJsonReceipt(io.stdout, receipt);
        commandExitState.exitCode = receipt.ok ? 0 : 1;
      } catch (error) {
        if (error instanceof CatalogWorkspaceMissingError) throw error;
        const failure = catalogDevSourceError(error);
        writeJsonReceipt(io.stdout, createCatalogDevFailureReceipt({
          command: 'deactivate', cwd, workspaceRoot: rawOptions.workspaceRoot,
          sourceId: rawOptions.sourceId, ...failure,
        }));
        commandExitState.exitCode = 1;
      }
    });

  const catalogSource = program
    .command('source')
    .description('Manage catalog sources');

  const writeCatalogSourceFailure = async (
    command: CatalogSourceMutationReceipt['command'],
    sourceId: string,
    json: boolean,
    error: unknown,
    sensitiveRoots: readonly string[] = [],
  ): Promise<void> => {
    const failure = sanitizeCatalogSourceError(error, env, sensitiveRoots) as Error & {
      code?: string;
      inventory?: { references?: CatalogSourceMutationReceipt['references'] };
      impact?: {
        primaryChange?: CatalogSourceMutationReceipt['primaryChange'];
        references?: CatalogSourceMutationReceipt['references'];
      };
    };
    const message = failure instanceof Error ? failure.message : String(error);
    if (json) {
      writeJsonReceipt(io.stdout, {
        receiptSchemaVersion: 6,
        command,
        ok: false,
        changed: false,
        sourceId,
        primaryChange: failure.impact?.primaryChange ?? null,
        references: failure.impact?.references ?? failure.inventory?.references ?? [],
        impact: failure.impact ?? failure.inventory ?? null,
        errors: [{ code: failure.code ?? failure.name ?? 'catalogSourceMutationFailed', message }],
      });
    }
    writeLine(writeLegacyDiagnostic, message);
    commandExitState.exitCode = 1;
  };

  const writeCatalogGenerationFailure = (
    command: 'catalog:source:sync' | 'catalog:source:status',
    sourceId: string | undefined,
    json: boolean,
    error: unknown,
  ): void => {
    const failure = sanitizeCatalogSourceError(error, env) as Error & {
      impact?: import('./types.js').CatalogSourceImpact;
    };
    const message = redactString(failure.message);
    if (json) {
      writeJsonReceipt(io.stdout, {
        ...(command === 'catalog:source:sync'
          ? { catalogGenerationSchemaVersion: 1 }
          : { catalogGenerationStatusSchemaVersion: 2 }),
        command,
        ok: false,
        ...(sourceId ? { sourceId } : {}),
        ...(failure.impact ? { impact: failure.impact } : {}),
        errors: [{ code: catalogGenerationErrorCode(error), message }],
      });
    }
    writeLine(writeLegacyDiagnostic, message);
    commandExitState.exitCode = 1;
  };

  const configLayerRecoveryResult = (result: CommandResult<object>, error: ConfigLayerError, pluginId?: string): CommandResult<object> => {
    result.nextActions = error.nextActions;
    for (const diagnostic of result.diagnostics.filter(({ code }) => code === error.code)) {
      diagnostic.subject = { ...diagnostic.subject, ...(pluginId ? { pluginId } : {}),
        ...(error.target ? { target: error.target } : {}) };
    }
    return result;
  };

  const writeConfigMutationFailure = async (
    command: ConfigMutationCommand,
    plugin: string | undefined,
    json: boolean,
    error: unknown,
    confirmationRetry?: string[],
  ): Promise<void> => {
    const { projectReceipt } = await import('./output/receipt-projection.js');
    const { ConfigLayerError } = await import('./utils/config-platforms.js');
    const { buildConfigMutationReceipt } = await import('./utils/plugin-config-write.js');
    const failure = await configMutationFailure(error, env, cwd);
    if (error instanceof ConfigLayerError) {
      const result = projectReceipt(`plugin.${command.replace(':', '.')}`, buildConfigMutationReceipt(command, {
        ok: false, overallState: 'failed', configWrite: failure.configWrite,
        ...(plugin ? { pluginId: plugin } : {}),
        errors: [{ code: error.code, message: error.message }],
      }));
      result.status = 'blocked';
      writeJsonReceipt(io.stdout, configLayerRecoveryResult(result, error, plugin));
      commandExitState.exitCode = publicExitCode(result);
      return;
    }
    const confirmation = (error as { confirmation?: Confirmation })?.confirmation;
    if (confirmation) {
      writeJsonReceipt(io.stdout, { command, ok: false, pluginId: plugin, configWrite: failure.configWrite,
        confirmation, confirmationRetry, errors: [failure] });
      commandExitState.exitCode = 3;
      return;
    }
    if (json || io.result) {
      await writeConfigMutationFailureReceipt(io.stdout, {
        command,
        ...(plugin ? { plugin } : {}),
      }, failure);
    }
    const message = json
      ? failure.message
      : redactString(sanitizeCatalogSourceErrorMessage(
          error instanceof Error ? error.message : String(error),
          env,
          [cwd],
        ));
    writeLine(writeLegacyDiagnostic, message);
    commandExitState.exitCode = failure.code === 'invalidArguments' ? 2
      : ['configSchemaUnavailable', 'schemaUnavailable', 'configUnavailable', 'requiredConfigMissing'].includes(failure.code) ? 3 : 1;
  };

  const withResolvedConfigMutationPlugin = async <T>(
    context: CliExecutionContext,
    selector: string,
    consume: (
      resolution: ResolvedCatalogPlugin,
      awHomeMutationToken: AwHomeMutationToken,
      catalogOperationContext: CatalogOperationContext,
    ) => Promise<T> | T,
    options?: { retainCompletedResultOnAbort?: true },
  ) => {
    const { parsePluginId, withResolvedCatalogPlugin } = await import('./utils/multi-source-catalog.js');
    const { resolveCatalogOperationContext } = await import('./utils/catalog-operation-context.js');
    const { withAwHomeMutationLock } = await import('./utils/aw-home-mutation-lock.js');
    const parsed = parsePluginId(selector);
    return withAwHomeMutationLock({
      env: context.env,
      signal: context.signal,
      onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status),
      action: async (awHomeMutationToken) => {
        const catalogOperationContext = await resolveCatalogOperationContext({
          ...(parsed.sourceId ? { sourceIds: [parsed.sourceId] } : {}),
          env: context.env,
          signal: context.signal,
        });
        return withResolvedCatalogPlugin({
          selector,
          cliVersion: resolveCliVersion(),
          operationContext: catalogOperationContext,
          env: context.env,
          signal: context.signal,
          retainCompletedResultOnAbort: options?.retainCompletedResultOnAbort,
          consume: (resolution) => consume(
            resolution,
            awHomeMutationToken,
            catalogOperationContext,
          ),
        });
      },
    });
  };

  catalogSource
    .command('sync')
    .argument('<id>')
    .option('--replace-damaged', 'replace a damaged Active entry with the current candidate', false)
    .option('-y, --yes', 'confirm affected, unknown, or damaged Active replacement impact', false)
    .option('-j, --json', 'print the source sync result as JSON', false)
    .action(async (id: string, rawOptions: RawDiagnosticsOptions & {
      check?: boolean;
      replaceDamaged?: boolean;
      yes?: boolean;
      json?: boolean;
    }) => {
      const { syncCatalogSourceCommand } = await import('./commands/catalog-generation.js');
      try {
        if (rawOptions.check && rawOptions.replaceDamaged) {
          throw new Error('catalog source sync --check cannot use --replace-damaged.');
        }
        const context = createActionContext('source.sync', rawOptions);
        const result = await runActionWithContext(context, () => withCliPhase(context.reporter, rawOptions.check ? 'check-remote-source' : 'sync-source', () => syncCatalogSourceCommand({
          signal: context.signal,
          sourceId: id,
          cliVersion: resolveCliVersion(),
          cwd,
          check: rawOptions.check === true,
          impactConfirmed: rawOptions.yes === true,
          replaceDamaged: rawOptions.replaceDamaged === true,
          env,
          runtime: { debugLogger: context.debugLogger, onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status) },
        }), { subject: id }));
        if (rawOptions.json) {
          writeJsonReceipt(io.stdout, {
            ...result,
            command: 'catalog:source:sync',
            ok: true,
          });
        } else {
          writeLine(io.stdout, rawOptions.check
            ? `Catalog source ${id} is valid.`
            : `Catalog source ${id}: ${result.outcome}.`);
        }
      } catch (error) {
        writeCatalogGenerationFailure(
          'catalog:source:sync',
          id,
          rawOptions.json === true,
          error,
        );
      }
    });

  catalogSource
    .command('status')
    .argument('[id]')
    .option('-j, --json', 'print offline Catalog source status schema 2 as JSON', false)
    .action(async (id: string | undefined, rawOptions: { json?: boolean }) => {
      const { catalogSourceStatusCommand } = await import('./commands/catalog-generation.js');
      try {
        const result = await catalogSourceStatusCommand({ sourceId: id, env });
        if (rawOptions.json) {
          writeJsonReceipt(io.stdout, result);
        } else {
          for (const source of result.sources) {
            const active = source.active
              ? `Active ${source.active.snapshotDigest}`
              : 'no Active';
            const readiness = source.compatibility?.state === 'unsupported'
              ? `incompatible (required: ${source.compatibility.requiredCapabilities.join(', ')}; missing: ${source.compatibility.missingCapabilities.join(', ')})`
              : source.activeReady ? 'ready' : 'not ready';
            writeLine(io.stdout, `${source.sourceId}: ${active}, ${readiness}`);
          }
        }
      } catch (error) {
        writeCatalogGenerationFailure(
          'catalog:source:status',
          id,
          rawOptions.json === true,
          error,
        );
      }
    });

  catalogSource
    .command('add')
    .argument('<id>')
    .addOption(new Option('--git <url>', 'add a Git catalog source'))
    .addOption(new Option('--path <path>', 'add a local path catalog source'))
    .addOption(new Option('--ref <ref>', 'use an explicit Git ref'))
    .addOption(new Option('--default-ref', 'select the Git ref from the CLI release channel'))
    .option('--subdir <path>', 'use a catalog snapshot below the Git repository root')
    .option('--no-auto-check', 'disable automatic update checks for this source')
    .option('--primary', 'make this source primary', false)
    .option('-y, --yes', 'confirm affected or unknown primary source references', false)
    .option('-j, --json', 'print mutation receipt as JSON', false)
    .action(async (id: string, rawOptions: RawDiagnosticsOptions & {
      git?: string;
      path?: string;
      ref?: string;
      defaultRef?: boolean;
      subdir?: string;
      autoCheck?: boolean;
      primary?: boolean;
      yes?: boolean;
      json?: boolean;
    }) => {
      const {
        addCatalogSourceCommand,
        preflightCatalogSourceMutation,
        explicitRefPolicy,
        sourceMutationConfirmation,
      } = await import('./commands/catalog-source.js');
      try {
        if ((rawOptions.git === undefined) === (rawOptions.path === undefined)) {
          throw new WriteCommandRequestError('catalog source add requires exactly one of `--git` or `--path`.');
        }
        if (rawOptions.git !== undefined && ((rawOptions.ref === undefined) === (rawOptions.defaultRef !== true))) {
          throw new WriteCommandRequestError('Git catalog source add requires exactly one of `--ref` or `--default-ref`.');
        }
        if (rawOptions.path !== undefined && (
          rawOptions.ref !== undefined || rawOptions.defaultRef === true || rawOptions.subdir !== undefined
        )) {
          throw new WriteCommandRequestError('Path catalog source add only accepts `--path`, `--primary`, `--no-auto-check`, and `--yes`.');
        }
        const source = rawOptions.git !== undefined
          ? {
              id,
              type: 'git' as const,
              primary: rawOptions.primary === true,
              url: rawOptions.git,
              refPolicy: explicitRefPolicy(rawOptions.ref, rawOptions.defaultRef === true),
              ...(rawOptions.subdir ? { subdir: rawOptions.subdir } : {}),
              ...(rawOptions.autoCheck === false ? { autoCheck: false } : {}),
            }
          : {
              id,
              type: 'path' as const,
              primary: rawOptions.primary === true,
              path: rawOptions.path!,
              ...(rawOptions.autoCheck === false ? { autoCheck: false } : {}),
            };
        const preview = source.primary
          ? await preflightCatalogSourceMutation({
              request: { action: 'add', source }, cwd, env,
            })
          : undefined;
        const context = createActionContext('source.add', rawOptions);
        const receipt = await addCatalogSourceCommand({
          runtime: { onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status) },
          source,
          cliVersion: resolveCliVersion(),
          cwd,
          env,
          ...(preview ? {
            expectedConfigDigest: preview.configDigest,
            expectedProposedConfigDigest: preview.proposedConfigDigest,
            expectedImpactDigest: preview.impactDigest,
          } : {}),
          requireImpactConfirmation: true,
          confirmImpact: rawOptions.yes === true,
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, { ...receipt, impact: preview?.references ?? null, confirmation: sourceMutationConfirmation(id, rawOptions.yes, preview) });
        else writeLine(io.stdout, `Catalog source ${id} added.`);
        for (const diagnostic of receipt.errors) writeLine(writeLegacyDiagnostic, `Warning: ${diagnostic.message}`);
      } catch (error) {
        await writeCatalogSourceFailure(
          'catalog:source:add',
          id,
          rawOptions.json === true,
          error,
          rawOptions.path === undefined ? [] : [rawOptions.path, path.resolve(cwd, rawOptions.path)],
        );
      }
    });

  catalogSource
    .command('update')
    .argument('<id>')
    .addOption(new Option('--git <url>', 'update a Git catalog URL'))
    .addOption(new Option('--path <path>', 'update a local catalog path'))
    .addOption(new Option('--ref <ref>', 'use an explicit Git ref'))
    .addOption(new Option('--default-ref', 'select the Git ref from the CLI release channel'))
    .addOption(new Option('--subdir <path>', 'update the Git catalog subdirectory'))
    .addOption(new Option('--no-subdir', 'remove the Git catalog subdirectory'))
    .addOption(new Option('--auto-check', 'enable automatic update checks for this source'))
    .addOption(new Option('--no-auto-check', 'disable automatic update checks for this source'))
    .option('-y, --yes', 'confirm a source identity change', false)
    .option('-j, --json', 'print mutation receipt as JSON', false)
    .action(async (id: string, rawOptions: RawDiagnosticsOptions & {
      git?: string;
      path?: string;
      ref?: string;
      defaultRef?: boolean;
      subdir?: string | false;
      autoCheck?: boolean;
      primary?: boolean;
      yes?: boolean;
      json?: boolean;
    }) => {
      const {
        preflightCatalogSourceMutation,
        explicitRefPolicy,
        updateCatalogSourceCommand,
        sourceMutationConfirmation,
      } = await import('./commands/catalog-source.js');
      try {
        if (rawOptions.git !== undefined && rawOptions.path !== undefined) {
          throw new WriteCommandRequestError('catalog source update cannot combine `--git` and `--path`.');
        }
        if (rawOptions.ref !== undefined && rawOptions.defaultRef === true) {
          throw new WriteCommandRequestError('catalog source update cannot combine `--ref` and `--default-ref`.');
        }
        const hasUpdate = rawOptions.primary === true || rawOptions.git !== undefined
          || rawOptions.path !== undefined
          || rawOptions.ref !== undefined
          || rawOptions.defaultRef === true
          || rawOptions.subdir !== undefined
          || rawOptions.autoCheck !== undefined;
        if (!hasUpdate) throw new WriteCommandRequestError('catalog source update requires at least one update option.');
        if (rawOptions.path !== undefined && (
          rawOptions.ref !== undefined || rawOptions.defaultRef === true || rawOptions.subdir !== undefined
        )) throw new WriteCommandRequestError('Path catalog source update only accepts `--path` and auto-check options.');
        const hasGitUpdate = rawOptions.git !== undefined
          || rawOptions.ref !== undefined
          || rawOptions.defaultRef === true
          || rawOptions.subdir !== undefined;
        const transportUpdate = rawOptions.path !== undefined
          ? {
              type: 'path' as const,
              path: rawOptions.path,
              ...(rawOptions.autoCheck !== undefined ? { autoCheck: rawOptions.autoCheck } : {}),
            }
          : hasGitUpdate ? {
              type: 'git' as const,
              ...(rawOptions.autoCheck !== undefined ? { autoCheck: rawOptions.autoCheck } : {}),
              ...(rawOptions.git !== undefined ? { url: rawOptions.git } : {}),
              ...(rawOptions.ref !== undefined || rawOptions.defaultRef === true
                ? { refPolicy: explicitRefPolicy(rawOptions.ref, rawOptions.defaultRef === true) }
                : {}),
              ...(rawOptions.subdir !== undefined
                ? { subdir: rawOptions.subdir === false ? null : rawOptions.subdir }
                : {}),
            }
            : { autoCheck: rawOptions.autoCheck! };
        const update = transportUpdate;
        const preview = await preflightCatalogSourceMutation({
          request: { action: 'update', sourceId: id, update, ...(rawOptions.primary ? { primary: true as const } : {}) }, cwd, env,
        });
        const context = createActionContext('source.update', rawOptions);
        const receipt = await updateCatalogSourceCommand({
          runtime: { onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status) },
          sourceId: id,
          update,
          ...(rawOptions.primary ? { primary: true as const } : {}),
          requireImpactConfirmation: true,
          confirmImpact: rawOptions.yes === true,
          cliVersion: resolveCliVersion(),
          cwd,
          env,
          expectedConfigDigest: preview.configDigest,
          expectedProposedConfigDigest: preview.proposedConfigDigest,
          expectedImpactDigest: preview.impactDigest,
          requireIdentityChangeConfirmation: true,
          confirmIdentityChange: rawOptions.yes === true,
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, { ...receipt, impact: preview.references, confirmation: sourceMutationConfirmation(id, rawOptions.yes, preview) });
        else writeLine(io.stdout, `Catalog source ${id} updated.`);
        for (const diagnostic of receipt.errors) writeLine(writeLegacyDiagnostic, `Warning: ${diagnostic.message}`);
      } catch (error) {
        await writeCatalogSourceFailure(
          'catalog:source:update',
          id,
          rawOptions.json === true,
          error,
          rawOptions.path === undefined ? [] : [rawOptions.path, path.resolve(cwd, rawOptions.path)],
        );
      }
    });

  catalogSource
    .command('remove')
    .argument('<id>')
    .option('-y, --yes', 'confirm affected or unknown source references', false)
    .option('-j, --json', 'print mutation receipt as JSON', false)
    .action(async (id: string, rawOptions: RawDiagnosticsOptions & { yes?: boolean; json?: boolean }) => {
      const { preflightCatalogSourceMutation, removeCatalogSourceCommand, sourceMutationConfirmation } = await import('./commands/catalog-source.js');
      try {
        const preview = await preflightCatalogSourceMutation({ request: { action: 'remove', sourceId: id }, cwd, env });
        const context = createActionContext('source.remove', rawOptions);
        const receipt = await removeCatalogSourceCommand({
          runtime: { onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status) },
          sourceId: id,
          cwd,
          env,
          requireImpactConfirmation: true,
          confirmImpact: rawOptions.yes === true,
        });
        if (rawOptions.json) writeJsonReceipt(io.stdout, { ...receipt, impact: preview.references, confirmation: sourceMutationConfirmation(id, rawOptions.yes, preview) });
        else writeLine(io.stdout, `Catalog source ${id} removed.`);
      } catch (error) {
        await writeCatalogSourceFailure('catalog:source:remove', id, rawOptions.json === true, error);
      }
    });

  const catalogStore = program
    .command('cache')
    .description('Inspect or prune the immutable Catalog store');

  catalogStore
    .command('status')
    .option('-j, --json', 'print Catalog store status as JSON', false)
    .action(async (rawOptions: RawDiagnosticsOptions & { json?: boolean }) => {
      const { catalogStoreErrorCode, catalogStoreStatus } = await import('./commands/catalog-store.js');
      try {
        const context = createActionContext('cache.status', rawOptions);
        const result = await runActionWithContext(context, () => catalogStoreStatus({ env, onProgress: (event) => reportCliPhase(context.reporter, event.phase, event.status, event) }));
        if (rawOptions.json) {
          writeJsonReceipt(io.stdout, result);
        } else if (result.entries.length === 0) {
          writeLine(io.stdout, 'Catalog store is empty.');
        } else {
          for (const entry of result.entries) {
            const bytes = entry.reclaimableBytes === null ? 'unknown bytes' : `${entry.reclaimableBytes} bytes`;
            writeLine(io.stdout, `${entry.storeKey}: ${entry.category}, ${entry.status}, ${entry.reason}, ${bytes}`);
          }
          writeLine(io.stdout, `Reclaimable: ${result.totals.reclaimableEntries} item(s).`);
          if (result.errors.length > 0) {
            writeLine(io.stderr, `${result.errors.length} item(s) could not be fully inspected and were retained.`);
          }
        }
        commandExitState.exitCode = result.ok ? 0 : 1;
      } catch (error) {
        const failure = sanitizeCatalogSourceError(error, env);
        const message = redactString(failure.message);
        if (rawOptions.json) writeJsonReceipt(io.stdout, {
          catalogStoreSchemaVersion: 2,
          command: 'catalog:store:status',
          ok: false,
          entries: [],
          errors: [{ code: catalogStoreErrorCode(error), message }],
        });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  catalogStore
    .command('prune')
    .option('--dry-run', 'inspect reclaimable items without deleting them', false)
    .option('-y, --yes', 'delete items classified as safely reclaimable', false)
    .option('-j, --json', 'print the prune receipt as JSON', false)
    .action(async (rawOptions: RawDiagnosticsOptions & { dryRun?: boolean; yes?: boolean; json?: boolean }) => {
      const { catalogStoreErrorCode, catalogStorePrune } = await import('./commands/catalog-store.js');
      const dryRun = rawOptions.yes !== true;
      try {
        if (rawOptions.dryRun === true && rawOptions.yes === true) {
          throw Object.assign(new Error('catalog store prune cannot combine `--dry-run` and `--yes`.'), {
            code: 'invalidArguments',
          });
        }
        const context = createActionContext('cache.prune', rawOptions);
        const result = await runActionWithContext(context, () => catalogStorePrune({ dryRun, env, onProgress: (event) => reportCliPhase(context.reporter, event.phase, event.status, event) }));
        if (rawOptions.json) {
          writeJsonReceipt(io.stdout, result);
        } else if (dryRun) {
          writeLine(io.stdout, `Dry run: ${result.entries.filter((entry) => entry.status === 'reclaimable').length} item(s) are reclaimable.`);
          writeLine(io.stdout, 'Run `aw cache prune --yes` to delete them.');
          if (result.errors.length > 0) writeLine(io.stderr, `${result.errors.length} item(s) could not be fully inspected and were retained.`);
        } else {
          writeLine(io.stdout, `Deleted ${result.deleted.length} Catalog store item(s) (${result.deletedBytes} bytes).`);
          if (result.errors.length > 0) writeLine(io.stderr, `${result.errors.length} item(s) could not be fully inspected or deleted and were retained.`);
        }
        commandExitState.exitCode = result.ok ? 0 : 1;
      } catch (error) {
        const failure = sanitizeCatalogSourceError(error, env);
        const message = redactString(failure.message);
        const code = catalogStoreErrorCode(error);
        if (rawOptions.json) writeJsonReceipt(io.stdout, {
          catalogStoreSchemaVersion: 2,
          command: 'catalog:store:prune',
          ok: false,
          overallState: 'failed',
          dryRun,
          entries: [],
          deleted: [],
          retained: [],
          errors: [{ code, message }],
          reclaimableBytes: null,
          deletedBytes: 0,
        });
        writeLine(writeLegacyDiagnostic, message);
        commandExitState.exitCode = 1;
      }
    });

  const recoveryCommand = (command: Command): Command => command
    .option('-j, --json', 'print one recovery receipt as JSON', false)
    .option('-v, --verbose', 'show command diagnostics', false)
    .option('-D, --debug', 'write debug diagnostics to a log file', false)
    .option('--log-file <path>', 'write debug diagnostics to the specified file');
  const contextualCommand = (command: Command): Command => recoveryCommand(command)
    .addOption(strictValueOption('--context <context>', 'user only, or user and current project', ['user', 'project']));
  const recoveryScope = (rawOptions: RawRecoveryOptions): Scope =>
    normalizeWriteRequest(() => parseScopeValue(rawOptions.scope));
  const recoveryContext = (rawOptions: RawRecoveryOptions): Scope | undefined => rawOptions.context === undefined
    ? undefined : normalizeWriteRequest(() => parseContextValue(rawOptions.context));
  const runRecoveryAction = async (
    command: string,
    rawOptions: RawRecoveryOptions,
    action: (context: CliExecutionContext) => Promise<RecoveryReceipt>,
  ): Promise<void> => {
    const context = createActionContext(command, rawOptions);
    const result = await runActionWithContext(context, () => action(context));
    if (rawOptions.json) writeJsonReceipt(io.stdout, result);
    else await renderRecoveryReceipt(io.stdout, result);
    commandExitState.exitCode = result.ok ? 0
      : result.errors.some((error) => error.code === 'invalidArguments') ? 2 : 1;
  };
  const showWorkContext = async (context: CliExecutionContext, rawOptions: RawRecoveryOptions) => {
    const { resolveWorkContext } = await import('./intent/work-context.js');
    if (rawOptions.scope === 'project' && rawOptions.context === 'user') {
      throw new WriteCommandRequestError('--scope project cannot be combined with --context user.');
    }
    const work = await resolveWorkContext({ cwd: context.cwd, context: recoveryContext(rawOptions),
      ...(rawOptions.scope === undefined ? {} : { scope: recoveryScope(rawOptions) }) });
    if (!rawOptions.json) writeLine(io.stdout, work.projectRoot
      ? `工作上下文：用户与当前项目 ${work.projectRoot}` : '工作上下文：仅用户');
    return work;
  };

  const targets = program.command('target').description('Manage the local platform policy');
  program.command('internal', { hidden: true }).description('AW host integration protocols')
    .command('cursor-workspace-open').description('Return current Cursor workspace plugin paths')
    .requiredOption('--scope <scope>', 'user or project scope')
    .option('--project-root <path>', 'the exact project workspace root')
    .option('--plugin-id <source/plugin>', 'return only the exact required plugin package')
    .action(async (rawOptions: { scope: string; projectRoot?: string; pluginId?: string }) => {
      const { runCursorWorkspaceHookCli } = await import('./platforms/cursor-workspace-hook.js');
      commandExitState.exitCode = await runCursorWorkspaceHookCli(['--scope', rawOptions.scope,
        ...(rawOptions.projectRoot ? ['--project-root', rawOptions.projectRoot] : []),
        ...(rawOptions.pluginId ? ['--plugin-id', rawOptions.pluginId] : [])],
      { cwd, env, stdin: options.stdin ?? process.stdin, stdout: io.stdout, stderr: io.stderr });
    });
  contextualCommand(targets.command('set').argument('[targets...]'))
    .option('--none', 'save an empty target set', false)
    .option('--force', 'save newly selected unavailable targets without bypassing installation requirements', false)
    .option('--apply', 'apply the saved target policy in this work context', false)
    .option('-y, --yes', 'confirm reviewed output changes', false)
    .action(async (agents: string[], rawOptions: RawRecoveryOptions) => {
      const { targetsSet } = await import('./commands/targets-command.js');
      const { normalizeAgents } = await import('./intent/deployment-preferences.js');
      if (rawOptions.none ? agents.length > 0 : agents.length === 0) {
        throw new WriteCommandRequestError('Use target IDs or --none, but not both.');
      }
      const normalized = normalizeWriteRequest(() => normalizeAgents(agents));
      await runRecoveryAction('targets:set', rawOptions, async (context) => {
        await showWorkContext(context, rawOptions);
        return targetsSet({ cwd: context.cwd, env: context.env, targets: normalized,
          context: recoveryContext(rawOptions), apply: rawOptions.apply, yes: rawOptions.yes,
          force: rawOptions.force,
          cliVersion: resolveCliVersion(), runtime: recoveryRuntime(context, rawOptions, true) });
      });
    });
  contextualCommand(targets.command('list'))
    .action(async (rawOptions: RawRecoveryOptions) => {
      const { targetsList } = await import('./commands/targets-command.js');
      return runRecoveryAction('targets:list', rawOptions, (context) =>
        targetsList({ cwd: context.cwd, env: context.env, context: recoveryContext(rawOptions),
          runtime: { nativeCliRunner: context.nativeCliRunner, reporter: context.reporter } }));
    });
  for (const action of ['exclude', 'include'] as const) {
    contextualCommand(targets.command(action).argument('<plugin>'))
      .addOption(strictValueOption('--target <target>', 'one canonical platform target', PLATFORM_TARGETS).makeOptionMandatory())
      .option('--apply', 'apply the saved exclusion policy in this work context', false)
      .option('-y, --yes', 'confirm reviewed output changes', false)
      .action(async (selector: string, rawOptions: RawRecoveryOptions & { target: string }) => {
        const { targetsChangeExclusion } = await import('./commands/targets-command.js');
        await runRecoveryAction(`targets:${action}`, rawOptions, async (context) => {
          await showWorkContext(context, rawOptions);
          return targetsChangeExclusion({ cwd: context.cwd, env: context.env, context: recoveryContext(rawOptions),
            selector, target: rawOptions.target, excluded: action === 'exclude', apply: rawOptions.apply,
            yes: rawOptions.yes, cliVersion: resolveCliVersion(), runtime: recoveryRuntime(context, rawOptions, true) });
        });
      });
  }

  const config = plugin.command('config').description('Manage user common and platform configuration');
  const configCommand = (command: Command): Command => command
    .addOption(strictValueOption('--platform <target>', 'configuration platform; omitted means common', PLATFORM_TARGETS))
    .addOption(strictValueOption('--context <context>', 'definition and reference context', ['user', 'project']))
    .option('-j, --json', 'print one JSON object', false)
    .option('-v, --verbose', 'show command diagnostics', false)
    .option('-D, --debug', 'write debug diagnostics to a log file', false)
    .option('--log-file <path>', 'write debug diagnostics to the specified file');
  const configMutation = (command: Command): Command => configCommand(command)
    .option('--apply', 'refresh existing affected outputs after saving', false)
    .option('--script-timeout <ms>', 'override plugin preApply timeout in milliseconds')
    .option('-y, --yes', 'confirm reviewed output changes', false);
  const configContext = async (context: CliExecutionContext, rawOptions: RawConfigOptions, apply = rawOptions.apply === true) => {
    const { resolveWorkContext } = await import('./intent/work-context.js');
    const requested = rawOptions.context === undefined ? apply ? undefined : 'user'
      : normalizeWriteRequest(() => parseContextValue(rawOptions.context));
    const work = await resolveWorkContext({ cwd: context.cwd, context: requested });
    if (apply && !rawOptions.json) writeLine(io.stdout, work.projectRoot
      ? `工作上下文：用户与当前项目 ${work.projectRoot}` : '工作上下文：仅用户');
    return work;
  };
  const configPlatform = (rawOptions: RawConfigOptions): PlatformTarget | undefined => rawOptions.platform === undefined
    ? undefined : normalizeWriteRequest(() => parsePlatformTargetValue(rawOptions.platform));

  configCommand(config.command('suggestions').description('Query dynamic configuration suggestions without saving'))
    .argument('<plugin>', 'source-qualified plugin ID')
    .argument('<field-path>', 'dot-separated field path, with optional array indices')
    .option('--dep <key=value>', 'override a dependency value', (value: string, previous: string[] = []) => [...previous, value])
    .addOption(strictValueOption('--timeout-ms <ms>', 'suggestion provider timeout in milliseconds'))
    .action(async (selector: string, field: string, rawOptions: RawConfigOptions & { dep?: string[]; timeoutMs?: string }) => {
      const { ConfigLayerError } = await import('./utils/config-platforms.js');
      const { CatalogPluginNotFoundError, parsePluginId, withResolvedCatalogPlugin } = await import('./utils/multi-source-catalog.js');
      const {
        ConfigSuggestionArgumentError,
        parseConfigSuggestionDependencyOverrides,
        parseConfigSuggestionFieldPath,
        preparePluginConfigSuggestions,
      } = await import('./utils/plugin-config-suggestions.js');
      const command = 'plugin.config.suggestions';
      const context = createActionContext(command, rawOptions);
      const platform = configPlatform(rawOptions);
      let parseValidSelector = false;
      let fieldPath: ReturnType<typeof parseConfigSuggestionFieldPath> | undefined;
      try {
        const parsed = normalizeWriteRequest(() => parsePluginId(selector));
        if (!parsed.sourceId) throw new ConfigSuggestionArgumentError('Use the source-qualified plugin ID.');
        parseValidSelector = true;
        const parts = parseConfigSuggestionFieldPath(field);
        fieldPath = parts;
        const dependencyOverrides = parseConfigSuggestionDependencyOverrides(rawOptions.dep ?? []);
        const timeout = rawOptions.timeoutMs;
        const timeoutMs = timeout === undefined ? undefined : (/^[0-9]+$/u.test(timeout) ? Number(timeout) : NaN);
        if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS
          || timeoutMs > CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS)) {
          throw new ConfigSuggestionArgumentError(`Use a decimal integer between ${CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS} and ${CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS} milliseconds.`);
        }
        const work = await configContext(context, rawOptions, false);
        const result = await withCliPhase(context.reporter, 'load-suggestions', () => runActionWithContext(context, () => withResolvedCatalogPlugin({
          selector, cliVersion: resolveCliVersion(), env: context.env, signal: context.signal,
          consume: async ({ plugin }) => {
            const prepared = await preparePluginConfigSuggestions({
              plugin, platform, context: work.context, cwd: context.cwd, env: context.env, fieldPath: parts,
              dependencyOverrides, timeoutMs, signal: context.signal,
            });
            const { status, items, message, diagnostics } = prepared.project(await prepared.run());
            const severity = status === 'unavailable' ? 'error' as const : status === 'ok' ? 'info' as const : 'warning' as const;
            const entries = status !== 'ok' && !diagnostics?.length ? [{
              code: status === 'unavailable' ? 'configSuggestionsUnavailable'
                : status === 'not-applicable' ? 'configSuggestionsNotApplicable' : 'configSuggestionsNoProbe',
              message: message || (status === 'unavailable' ? 'Suggestions are unavailable.'
                : status === 'not-applicable' ? 'Suggestions do not apply to this selection.' : 'No suggestion probe for this selection.'),
            }] : diagnostics ?? [];
            return commandResult(command, { pluginId: prepared.pluginId, fieldPath: prepared.fieldPath, profile: prepared.profile,
              provider: prepared.provider, providerPluginId: prepared.providerPluginId, kind: prepared.kind, status, items,
              ...(message === undefined ? {} : { message }), ...(diagnostics === undefined ? {} : { diagnostics }) }, {
              status: status === 'unavailable' ? 'failed' : 'success',
              diagnostics: entries.map((entry) => ({ ...entry, severity, subject: {
                pluginId: prepared.providerPluginId, ...(platform === undefined ? {} : { target: platform }), field,
              } })),
            });
          },
        })), { subject: parts.join('.'), profile: platform ?? 'common', failed: (value) => value.status === 'failed' || value.status === 'blocked' });
        writeJsonReceipt(io.stdout, result);
        commandExitState.exitCode = publicExitCode(result);
      } catch (error) {
        context.signal?.throwIfAborted();
        if (error instanceof ConfigLayerError) {
          const result = commandResult(command, {}, { status: 'blocked', diagnostics: [{
            code: error.code, severity: 'error', message: error.message,
            subject: { pluginId: selector, ...(platform === undefined ? {} : { target: platform }), field },
          }], nextActions: error.nextActions });
          writeJsonReceipt(io.stdout, result);
          commandExitState.exitCode = publicExitCode(result);
          return;
        }
        const argumentError = error instanceof ConfigSuggestionArgumentError || error instanceof WriteCommandRequestError
          || error instanceof CatalogPluginNotFoundError;
        const result = commandResult(command, {}, { status: 'failed', diagnostics: [{
          code: argumentError ? 'invalidArguments' : 'configSuggestionsUnavailable', severity: 'error',
          message: error instanceof ConfigSuggestionArgumentError || error instanceof WriteCommandRequestError ? error.message
            : error instanceof CatalogPluginNotFoundError ? 'The selected plugin is not in the active Catalog.'
              : 'The config suggestion provider could not be prepared.',
          subject: { ...(parseValidSelector ? { pluginId: selector } : {}),
            ...(platform === undefined ? {} : { target: platform }), ...(fieldPath === undefined ? {} : { field }) },
        }] });
        writeJsonReceipt(io.stdout, result);
        commandExitState.exitCode = publicExitCode(result, argumentError);
      }
    });

  for (const command of ['schema', 'list', 'get'] as const) {
    const entry = configCommand((command === 'list' ? new Command(command) : config.command(command)).argument('<plugin>'));
    if (command === 'get') entry.argument('[key]');
    entry.action(async (...args: unknown[]) => {
      const { projectReceipt } = await import('./output/receipt-projection.js');
      const selector = args[0] as string;
      const key = command === 'get' ? args[1] as string | undefined : undefined;
      const rawOptions = args[command === 'get' ? 2 : 1] as RawConfigOptions;
      const context = createActionContext(`config:${command}`, rawOptions);
      const work = await configContext(context, rawOptions);
      const resolved = await runActionWithContext(context, () => resolveMultiSourceConfigRead({
        selector, key, schemaOnly: command === 'schema', rawOptions: { ...rawOptions, context: work.context }, context,
      }));
      if (rawOptions.json || io.result) {
        const result = projectReceipt(`plugin.config.${command}`, {
          ok: true, configSchemaVersion: 5, command: `config:${command}`,
          plugin: resolved.pluginName, pluginName: resolved.pluginName, pluginId: resolved.pluginId,
          sourceId: resolved.sourceId, sourceIdentity: resolved.sourceIdentity,
          context: work, platform: configPlatform(rawOptions) ?? 'common',
          ...(resolved.result.schema ? { schema: resolved.result.schema } : {}),
          fields: command === 'schema' ? resolved.result.fieldDefinitions ?? {} : resolved.result.fields,
          ...(key === undefined ? {} : { key }),
        });
        if (command === 'get') for (const field of resolved.result.fields) {
          const definition = resolved.result.fieldDefinitions?.[field.key];
          if (field.kind !== 'manifest' || field.valueState !== 'invalid' || !definition?.sensitive) continue;
          result.nextActions.push({ kind: 'command',
            argv: ['aw', 'plugin', 'config', 'set', resolved.pluginId, field.key,
              '--context', work.context, ...(resolved.result.platform ? ['--platform', resolved.result.platform] : []), '--value-stdin'],
            reason: 'Replace the invalid sensitive configuration value through stdin.', requiresConfirmation: false });
        }
        writeJsonReceipt(io.stdout, result);
      }
      else if (command === 'schema') writeJsonReceipt(io.stdout, resolved.result.fieldDefinitions ?? {});
      else await writeConfigReadHuman(io.stdout, resolved.result, resolved.pluginId);
    });
  }

  for (const command of ['set', 'edit', 'unset'] as const) {
    const entry = configMutation((command === 'edit' ? new Command(command) : config.command(command)).argument('<plugin>'));
    if (command !== 'edit') entry.argument('<field>');
    if (command === 'set') entry
      .option('--value-json <json>', 'set an exact JSON value')
      .option('--value-stdin', 'read the exact string value until stdin EOF', false)
      .option('--preset <id>', 'use a declared preset');
    entry.action(async (...args: unknown[]) => {
      const { preparePublicConfigConfirmation } = await import('./commands/public-config-confirmation.js');
      const { projectReceipt } = await import('./output/receipt-projection.js');
      const { observePreferences } = await import('./intent/deployment-preferences.js');
      const { assertConfigLayerWritable, assertPluginConfigPlatform, ConfigLayerError } = await import('./utils/config-platforms.js');
      const {
        coercePluginConfigUpdates,
        assertPluginConfigMutationCandidate,
        PluginConfigValueValidationError,
        readPluginConfigStore,
      } = await import('./utils/plugin-config.js');
      const {
        applyPluginConfigWrite,
        buildConfigMutationReceipt,
        configApplyLayerFailure,
      } = await import('./utils/plugin-config-write.js');
      const selector = args[0] as string;
      const rawOptions = args[command === 'edit' ? 1 : 2] as RawConfigOptions;
      let key = command === 'edit' ? undefined : args[1] as string;
      const context = createActionContext(`config:${command}`, rawOptions);
      let resolvedPluginId: string | undefined;
      try {
        let cleanupApplyError: ConfigLayerError | undefined;
        const work = await configContext(context, rawOptions);
        const platform = configPlatform(rawOptions);
        const scriptTimeoutMs = normalizeWriteRequest(() => resolveScriptTimeoutMs(rawOptions));
        if (command === 'edit' && (!isWizardAvailable(context, rawOptions) || !context.prompt.select || !context.prompt.input)) {
          throw new WriteCommandRequestError('config edit requires an interactive terminal. Use config set for scripts.');
        }
        const explicitValueCount = [rawOptions.valueJson !== undefined, rawOptions.valueStdin === true,
          rawOptions.preset !== undefined].filter(Boolean).length;
        if (command === 'set' && (explicitValueCount > 1 || explicitValueCount === 0
          && !(context.interactive && context.isTty && !context.isCi && !rawOptions.json))) {
          throw new WriteCommandRequestError('Use exactly one of --value-json, --value-stdin, or --preset.');
        }
        const receipt = await runActionWithContext(context, () => withResolvedConfigMutationPlugin(
          context, selector, async ({ pluginId, source, plugin }, awHomeMutationToken, catalogOperationContext) => {
            resolvedPluginId = pluginId;
            assertPluginConfigPlatform(plugin.manifest, platform);
            const preferences = await observePreferences({ scope: 'user', cwd: context.cwd, env: context.env });
            if (command !== 'unset' || rawOptions.apply) {
              try { assertConfigLayerWritable(pluginId, plugin.manifest, preferences, platform); }
              catch (error) {
                if (command !== 'unset' || !(error instanceof ConfigLayerError)) throw error;
                cleanupApplyError = error;
              }
            }
            if (!plugin.manifest.config && command !== 'unset') throw Object.assign(new Error(
              `configSchemaUnavailable: Plugin "${plugin.manifest.name}" does not declare an AW config schema.`),
            { code: 'configSchemaUnavailable' });
            const fields = plugin.manifest.config ? selectPluginConfigProfile(plugin.manifest.config, platform).fields : {};
            if (command === 'edit') {
              const selected = await context.prompt.select!({ message: `编辑用户${platform ?? 'common'}配置`,
                choices: Object.entries(fields).map(([value, field]) => ({ value, label: field.title ?? value })) });
              if (selected.cancelled || selected.action !== 'select' || selected.value === undefined) return undefined;
              key = selected.value;
            }
            const field = fields[key!];
            const store = await readPluginConfigStore({ sourceId: source.sourceId,
              sourceIdentity: source.sourceIdentity, logicalIdentity: source.logicalIdentity,
              pluginName: plugin.manifest.name, scope: 'user', platform, cwd: context.cwd, env: context.env,
              schema: fields });
            if (command === 'unset') {
              if (!Object.hasOwn(store.values, key!)) throw new WriteCommandRequestError(`Unknown config key "${key}" in the selected layer.`);
            } else if (!field) throw new WriteCommandRequestError(`Unknown config key "${key}".`);
            let inputValue: unknown;
            if (command !== 'unset') {
              const sensitive = field!.sensitive === true;
              if (sensitive && (rawOptions.valueJson !== undefined || rawOptions.preset !== undefined)) {
                throw Object.assign(new WriteCommandRequestError('Sensitive config requires --value-stdin.'), { code: 'sensitiveConfigInputUnsupported' });
              }
              if (rawOptions.valueStdin) inputValue = await readUtf8Stdin(context.stdin);
              else if (sensitive) {
                if (!context.interactive || !context.isTty || context.isCi || rawOptions.json || !context.prompt.password) {
                  throw new Error('sensitiveConfigStdinRequired: Use --value-stdin outside an interactive terminal.');
                }
                const response = await context.prompt.password({ message: `输入 ${field!.title ?? key}`, mask: true });
                if (response.cancelled || response.action !== 'select' || response.value === undefined) return undefined;
                inputValue = response.value;
              } else if (command === 'edit' || explicitValueCount === 0) {
                if (!context.prompt.input) throw new WriteCommandRequestError('Use --value-json, --value-stdin, or --preset.');
                const response = await context.prompt.input({ message: `输入 ${field!.title ?? key} 的 JSON 值`,
                  defaultValue: JSON.stringify(store.values[key!]) });
                if (response.cancelled || response.action !== 'select' || response.value === undefined) return undefined;
                try { inputValue = JSON.parse(response.value) as unknown; }
                catch { throw new WriteCommandRequestError('Enter a valid JSON value.'); }
              } else if (rawOptions.valueJson !== undefined) {
                try { inputValue = JSON.parse(rawOptions.valueJson) as unknown; }
                catch { throw new WriteCommandRequestError('--value-json must contain valid JSON.'); }
              } else {
                if (field!.type === 'set') {
                  throw new WriteCommandRequestError('Set fields do not support --preset; use --value-json with a JSON array.');
                }
                const preset = field!.choices?.presets.find((candidate) => candidate.id === rawOptions.preset);
                if (!preset) throw new WriteCommandRequestError(`Unknown preset "${rawOptions.preset}".`);
                inputValue = structuredClone(preset.value);
              }
            }
            if (command !== 'unset') {
              try { inputValue = (await coercePluginConfigUpdates({ schema: fields, updates: { [key!]: inputValue }, cwd: context.cwd }))[key!]; }
              catch (error) {
                throw new WriteCommandRequestError(
                  (error instanceof PluginConfigValueValidationError ? error.publicMessage : undefined)
                    ?? `Invalid value for configuration field "${key}".`,
                );
              }
            }
            try {
              await assertPluginConfigMutationCandidate({ sourceId: source.sourceId, sourceIdentity: source.sourceIdentity,
                logicalIdentity: source.logicalIdentity, pluginName: plugin.manifest.name, manifest: plugin.manifest,
                scope: work.context, platform, cwd: context.cwd, env: context.env,
                updates: command === 'unset' ? {} : { [key!]: inputValue as import('./utils/plugin-config.js').PluginConfigValue }, removeKeys: command === 'unset' ? [key!] : [] });
            } catch (error) {
              if ((error as { code?: string })?.code === 'configReferenceInvalid') throw new WriteCommandRequestError(`Invalid value or reference for configuration field "${key}".`);
              throw error;
            }
            const mutation = command === 'unset' ? { kind: 'patch' as const, removeKeys: [key!] } : { kind: 'patch' as const, updates: { [key!]: inputValue } };
            const apply = rawOptions.apply === true && !cleanupApplyError;
            const reviewed = apply ? await preparePublicConfigConfirmation({ plugin, scope: work.context,
              context: work.context, platform, cwd: context.cwd, env: context.env, cliVersion: resolveCliVersion(),
              nativeCliRunner: context.nativeCliRunner, awHomeMutationToken, yes: rawOptions.yes, mutation,
              rebuildRuntime: { ...context, awHomeMutationToken, catalogOperationContext,
                expectedGenerationSetDigest: catalogOperationContext.generationSetDigest,
                ...(scriptTimeoutMs === undefined ? {} : { scriptTimeoutMs }) } })
              : undefined;
            const confirmation = reviewed?.confirmation ?? { required: false, provided: rawOptions.yes === true, effects: [] };
            const writeReceipt = await applyPluginConfigWrite({ plugin, pluginName: plugin.manifest.name,
              scope: work.context, context: work.context, platform, cliVersion: resolveCliVersion(),
              cwd: context.cwd, env: context.env, nativeCliRunner: context.nativeCliRunner,
              rebuildRuntime: { ...context, awHomeMutationToken, catalogOperationContext,
                expectedGenerationSetDigest: catalogOperationContext.generationSetDigest,
                ...(scriptTimeoutMs === undefined ? {} : { scriptTimeoutMs }) },
              awHomeMutationToken, request: command === 'unset' ? { removeKeys: [key!] } : { updates: { [key!]: inputValue } },
              reviewedSelection: reviewed?.selection, reviewedSelectionToken: awHomeMutationToken,
              reviewedConfirmation: reviewed?.confirmation, lockedCommands: reviewed?.lockedCommands, preApplyAuthorizedTargets: reviewed?.preApplyAuthorization,
              expectedCommandPackageEvidence: reviewed?.commandPackageEvidence,
              expectedHostPermissionEffects: reviewed?.hostPermissionEffects,
              apply, sharedNativeApplyConfirmed: rawOptions.yes === true,
              preApplyConfirmed: rawOptions.yes === true });
            return buildConfigMutationReceipt(`config:${command}`, {
              ...writeReceipt, confirmation, ok: writeReceipt.overallState === 'succeeded' && !cleanupApplyError, plugin: plugin.manifest.name,
              ...(cleanupApplyError ? {
                overallState: 'partial' as const,
                apply: configApplyLayerFailure(cleanupApplyError),
              } : {}),
              pluginName: plugin.manifest.name, pluginId, sourceId: source.sourceId, sourceIdentity: source.sourceIdentity,
              context: work, platform: platform ?? 'common',
              ...(command === 'unset' ? { removedKey: key, existed: true } : {}),
              affectedFields: [{ key: key!, title: field?.title ?? key!, kind: 'manifest' as const, reserved: false,
                action: command === 'unset' ? 'unset' as const : 'set' as const, scope: 'user' as const,
                ...(writeReceipt.staleRemovedKeys?.includes(key!) ? { stale: true as const } : {}) }],
            });
          }));
        if (!receipt) return;
        if (cleanupApplyError) {
          const result = projectReceipt(`plugin.config.${command}`, receipt);
          writeJsonReceipt(io.stdout, configLayerRecoveryResult(result, cleanupApplyError, receipt.pluginId));
        } else if (rawOptions.json || io.result) writeJsonReceipt(io.stdout, receipt);
        else {
          writeLine(io.stdout, `已保存 ${receipt.plugin}.${key}（用户 ${platform ?? 'common'} 配置）。`);
          writeConfigApplyNotice(io.stderr, receipt);
        }
        commandExitState.exitCode = receipt.overallState === 'succeeded' ? 0 : 1;
      } catch (error) {
        await writeConfigMutationFailure(`config:${command}`, resolvedPluginId ?? selector, rawOptions.json === true, error);
      }
    });
  }

  configMutation(config.command('reset').argument('<plugin>'))
    .action(async (selector: string, rawOptions: RawConfigOptions) => {
      const { preparePublicConfigConfirmation } = await import('./commands/public-config-confirmation.js');
      const { deriveConfirmation } = await import('./lifecycle/confirmation.js');
      const { projectReceipt } = await import('./output/receipt-projection.js');
      const { observePreferences } = await import('./intent/deployment-preferences.js');
      const { assertConfigLayerWritable, assertPluginConfigPlatform, ConfigLayerError } = await import('./utils/config-platforms.js');
      const {
        buildConfigMutationReceipt,
        configApplyLayerFailure,
        resetPluginConfigWithHelper,
      } = await import('./utils/plugin-config-write.js');
      const { CatalogLeaseEscapeError, withResolvedCatalogPlugin } = await import('./utils/multi-source-catalog.js');
      const { resolveCatalogOperationContext } = await import('./utils/catalog-operation-context.js');
      const { withAwHomeMutationLock } = await import('./utils/aw-home-mutation-lock.js');
      const context = createActionContext('config:reset', rawOptions);
      let resolvedPluginId: string | undefined;
      try {
        let cleanupApplyError: ConfigLayerError | undefined;
        const work = await configContext(context, rawOptions);
        const platform = configPlatform(rawOptions);
        const scriptTimeoutMs = normalizeWriteRequest(() => resolveScriptTimeoutMs(rawOptions));
        const resetReceipt = await runActionWithContext(context, () => withAwHomeMutationLock({
          env: context.env, signal: context.signal, onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status),
          action: async (awHomeMutationToken) => {
            const located = await resolveStoredConfigResetIdentity({ selector, context, scope: 'user' });
            resolvedPluginId = located.pluginId;
            const confirmDeletion = (): Confirmation => {
              const confirmation = deriveConfirmation({ kind: 'config-reset', pluginId: located.pluginId,
                target: platform, provided: rawOptions.yes });
              if (!confirmation.provided) throw Object.assign(new Error('Repeat the command with --yes to confirm the listed effects.'), {
                code: 'confirmationRequired', confirmation,
              });
              return confirmation;
            };
            const deletionReview = rawOptions.apply ? undefined : confirmDeletion();
            const resetStore = async (plugin: ResolvedCatalogPlugin['plugin'] | null, pluginError: Error | null,
              catalogOperationContext?: CatalogOperationContext) => {
              if (plugin) assertPluginConfigPlatform(plugin.manifest, platform);
              if (plugin && rawOptions.apply) {
                try { assertConfigLayerWritable(located.pluginId, plugin.manifest, await observePreferences({
                  scope: 'user', cwd: context.cwd, env: context.env,
                }), platform); }
                catch (error) {
                  if (!(error instanceof ConfigLayerError)) throw error;
                  cleanupApplyError = error;
                }
              }
              const apply = rawOptions.apply === true && !cleanupApplyError;
              const rebuildRuntime = { ...context, awHomeMutationToken, catalogOperationContext,
                expectedGenerationSetDigest: catalogOperationContext?.generationSetDigest, scriptTimeoutMs };
              const reviewed = plugin && apply ? await preparePublicConfigConfirmation({ plugin,
                scope: work.context, context: work.context, platform, cwd: context.cwd, env: context.env,
                cliVersion: resolveCliVersion(), nativeCliRunner: context.nativeCliRunner, awHomeMutationToken,
                yes: rawOptions.yes, mutation: { kind: 'reset' }, rebuildRuntime }) : undefined;
              const confirmation = reviewed?.confirmation ?? deletionReview ?? confirmDeletion();
              const receipt = await resetPluginConfigWithHelper({ ...located, plugin, pluginError, platform, scope: work.context,
                context: work.context, cliVersion: resolveCliVersion(), cwd: context.cwd, env: context.env, awHomeMutationToken,
                nativeCliRunner: context.nativeCliRunner, apply,
                reviewedSelection: reviewed?.selection, reviewedSelectionToken: awHomeMutationToken,
                reviewedConfirmation: reviewed?.confirmation, lockedCommands: reviewed?.lockedCommands, preApplyAuthorizedTargets: reviewed?.preApplyAuthorization,
                expectedCommandPackageEvidence: reviewed?.commandPackageEvidence, expectedHostPermissionEffects: reviewed?.hostPermissionEffects, rebuildRuntime,
                sharedNativeApplyConfirmed: reviewed?.confirmation.provided, preApplyConfirmed: reviewed?.confirmation.provided });
              return { ...receipt, ...located, confirmation,
                ...(cleanupApplyError ? {
                  overallState: 'partial' as const,
                  apply: configApplyLayerFailure(cleanupApplyError),
                } : {}),
              };
            };
            let started = false;
            try {
              const operationContext = await resolveCatalogOperationContext({ sourceIds: [located.sourceId],
                env: context.env, signal: context.signal });
              return await withResolvedCatalogPlugin({ selector: located.pluginId, cliVersion: resolveCliVersion(),
                operationContext, env: context.env, signal: context.signal, consume: ({ plugin }) => {
                  started = true;
                  return resetStore(plugin, null, operationContext);
                } });
            } catch (error) {
              if (started || context.signal?.aborted || error instanceof CatalogLeaseEscapeError) throw error;
              return resetStore(null, error instanceof Error ? error : new Error(String(error)));
            }
          },
        }));
        const receipt = buildConfigMutationReceipt('config:reset', { ...resetReceipt,
          ok: resetReceipt.overallState === 'succeeded', context: work, platform: platform ?? 'common' });
        if (cleanupApplyError) {
          const result = projectReceipt('plugin.config.reset', receipt);
          writeJsonReceipt(io.stdout, configLayerRecoveryResult(result, cleanupApplyError, receipt.pluginId));
        } else if (rawOptions.json || io.result) writeJsonReceipt(io.stdout, receipt);
        else {
          writeLine(io.stdout, `已恢复 ${receipt.plugin} 的用户 ${platform ?? 'common'} 默认配置。`);
          writeConfigApplyNotice(io.stderr, receipt);
        }
        commandExitState.exitCode = receipt.overallState === 'succeeded' ? 0 : 1;
      } catch (error) { await writeConfigMutationFailure('config:reset', resolvedPluginId ?? selector, rawOptions.json === true, error); }
    });

  contextualCommand(config.command('apply').argument('<plugin>'))
    .addOption(strictValueOption('--platform <target>', 'apply the selected configuration profile', PLATFORM_TARGETS))
    .option('--target <target>', 'limit existing-output refresh to this platform target', collectUniqueOption)
    .option('-y, --yes', 'confirm reviewed output changes', false)
    .option('--script-timeout <ms>', 'override plugin preApply timeout in milliseconds')
    .action(async (selector: string, rawOptions: RawConfigOptions) => {
      const { preparePublicConfigConfirmation } = await import('./commands/public-config-confirmation.js');
      const { observePreferences } = await import('./intent/deployment-preferences.js');
      const {
        assertConfigLayerWritable,
        ConfigLayerError,
        resolveActiveConfigPlatforms,
      } = await import('./utils/config-platforms.js');
      const {
        ConfigApplyInterruptedError,
        applyPluginConfig,
        buildConfigMutationReceipt,
        configActiveAvailabilityError,
      } = await import('./utils/plugin-config-write.js');
      const { CatalogLeaseEscapeError, parsePluginId } = await import('./utils/multi-source-catalog.js');
      const { recoveryInterruptionCode } = await import('./recovery/interruption.js');
      const context = createActionContext('config:apply', rawOptions);
      const work = await configContext(context, rawOptions, true);
      const platform = configPlatform(rawOptions);
      const targets = rawOptions.target?.map((target) => normalizeWriteRequest(() => parsePlatformTargetValue(target)));
      const scriptTimeoutMs = normalizeWriteRequest(() => resolveScriptTimeoutMs(rawOptions));
      let resolved: { plugin: string; pluginId: string; sourceId: string } | undefined;
      let confirmed: Confirmation | undefined;
      const receipt = await runActionWithContext(context, () => withResolvedConfigMutationPlugin(context, selector,
        async ({ plugin, pluginId, source }, awHomeMutationToken, catalogOperationContext) => {
          const identity = { plugin: plugin.manifest.name, pluginId, sourceId: source.sourceId };
          resolved = identity;
          const preferences = await observePreferences({ scope: 'user', cwd: context.cwd, env: context.env });
          resolveActiveConfigPlatforms(pluginId, plugin.manifest, preferences);
          for (const selected of [...(platform ? [platform] : []), ...(targets ?? [])]) {
            assertConfigLayerWritable(pluginId, plugin.manifest, preferences, selected);
          }
          const rebuildRuntime = { ...context, catalogOperationContext,
            expectedGenerationSetDigest: catalogOperationContext.generationSetDigest, scriptTimeoutMs };
          const reviewed = await preparePublicConfigConfirmation({ plugin, scope: work.context, context: work.context, platform, targets,
            cwd: context.cwd, env: context.env, cliVersion: resolveCliVersion(), nativeCliRunner: context.nativeCliRunner,
            awHomeMutationToken, yes: rawOptions.yes, rebuildRuntime });
          confirmed = reviewed.confirmation;
          const applied = await applyPluginConfig({ plugin, scope: work.context, context: work.context, platform, targets,
            expectedEvidence: reviewed.evidence,
            reviewedConfirmation: reviewed.confirmation,
            expectedHostPermissionEffects: reviewed.hostPermissionEffects,
            cliVersion: resolveCliVersion(), cwd: context.cwd, env: context.env, awHomeMutationToken,
            nativeCliRunner: context.nativeCliRunner, sharedNativeApplyConfirmed: rawOptions.yes === true,
            preApplyConfirmed: rawOptions.yes === true, preApplyAuthorizedTargets: reviewed.preApplyAuthorization, rebuildRuntime,
          }, reviewed.lockedPreparation).catch((error: unknown) => {
            if (!(error instanceof ConfigApplyInterruptedError)) throw error;
            return { configWrite: error.configWrite, overallState: 'partial' as const,
              apply: error.apply, errors: [{ code: error.code, message: error.operationDiagnostic.safeMessage }] };
          });
          return { ...applied, ...identity, confirmation: reviewed.confirmation, context: work, platform: platform ?? 'common' };
        }, { retainCompletedResultOnAbort: true })).catch(async (error: unknown) => {
          if (error instanceof ConfigLayerError) {
            await writeConfigMutationFailure('config:apply', resolved?.pluginId ?? selector, rawOptions.json === true, error);
            return undefined;
          }
          if (error instanceof CatalogLeaseEscapeError) throw error;
          if (error && typeof error === 'object' && 'confirmation' in error) {
            let retry: string[] | undefined;
            if (resolved && 'onlyConfirmationRequired' in error && error.onlyConfirmationRequired === true) {
              retry = ['aw', 'plugin', 'config', 'apply', resolved.pluginId, '--context', work.context];
              if (platform) retry.push('--platform', platform);
              for (const target of targets ?? []) retry.push('--target', target);
              if (scriptTimeoutMs !== undefined) retry.push('--script-timeout', String(scriptTimeoutMs));
            }
            await writeConfigMutationFailure('config:apply', resolved?.pluginId ?? selector, rawOptions.json === true, error, retry);
            return undefined;
          }
          const sourceError = configActiveAvailabilityError(error);
          if (!resolved && sourceError) {
            return { plugin: selector, confirmation: null, context: work, configWrite: 'notStarted' as const,
              overallState: 'failed' as const, errors: [sourceError] };
          }
          const code = recoveryInterruptionCode(error, context.signal);
          if (!code) throw error;
          if (!resolved) parsePluginId(selector);
          const message = code === 'processCleanupUnconfirmed' ? 'Process cleanup could not be confirmed.'
            : 'The command was interrupted before configuration apply completed.';
          return { ...(resolved ?? { plugin: selector }), confirmation: confirmed ?? null,
            context: work, configWrite: 'notStarted' as const,
            overallState: 'failed' as const, errors: [{ code, message }] };
        });
      if (!receipt) return;
      const result = buildConfigMutationReceipt('config:apply', { ...receipt,
        ok: receipt.overallState === 'succeeded' });
      if (rawOptions.json || io.result) writeJsonReceipt(io.stdout, result);
      else {
        const outcome = result.ok ? '完成' : result.overallState === 'partial' ? '部分失败' : '失败';
        writeLine(io.stdout, `配置应用：${outcome}。`);
        if ('apply' in result && result.apply) {
          writeConfigApplyNotice(io.stderr, { ...result, apply: result.apply, warnings: [] });
        } else if ('errors' in result) {
          for (const error of result.errors ?? []) writeLine(io.stderr, error.message);
        }
      }
      commandExitState.exitCode = result.ok ? 0 : result.overallState === 'failed' && 'apply' in result ? 3 : 1;
    });

  configurePublicCommands(program, options, io, commandExitState, writeLegacyDiagnostic);
  Object.assign(program, { __awCommandExitState: commandExitState });
  return program;
}

/** Invoke the packaged author tool. Its JSON remains an internal child-process protocol. */
async function runAuthoringCliAdapter(argv: string[], options: CliRuntimeOptions): Promise<number> {
  const { resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
  const io = { ...createDefaultIo(), ...options.io };
  const authoringPluginCommand = argv[0] === 'plugin';
  const explicitWorkspace = argv.some((token) => token === '--workspace-root' || token.startsWith('--workspace-root='));
  const authoringScriptByCommand: Record<string, string> = {
      init: 'init-plugin.mjs',
      'add-skill': 'add-skill.mjs',
      remove: 'remove-plugin.mjs',
      validate: 'validate-plugin.mjs',
      status: 'plugin-status.mjs',
    };
    const authoringScript = authoringPluginCommand
      ? authoringScriptByCommand[argv[1] ?? '']
      : argv[0] === 'skill' && argv[1] === 'validate'
        ? 'validate-skill.mjs'
        : undefined;
    if (authoringScript && ((!argv.includes('--help') && !argv.includes('-h'))
      || explicitWorkspace && ['remove', 'status'].includes(argv[1] ?? ''))) {
      const authoringArgs = argv.slice(2);
      let authoringEnv = options.env ?? process.env;
      if (
        argv[0] === 'plugin'
        && !authoringArgs.some((token) => token === '--plugin-root' || token.startsWith('--plugin-root='))
      ) {
        let explicitRoot: string | undefined;
        for (let index = 0; index < authoringArgs.length; index += 1) {
          const token = authoringArgs[index]!;
          if (token.startsWith('--workspace-root=')) explicitRoot = token.slice('--workspace-root='.length);
          if (token === '--workspace-root') explicitRoot = authoringArgs[index + 1];
        }
        const originalCwd = options.cwd ?? process.cwd();
        let discoveryCwd = originalCwd;
        if (argv[1] === 'validate') {
          const valueOptions = new Set(['--workspace-root', '--claude-skill-profile', '--version-base']);
          for (let index = 0; index < authoringArgs.length; index += 1) {
            const token = authoringArgs[index]!;
            if (valueOptions.has(token)) {
              index += 1;
              continue;
            }
            if (!token.startsWith('-')) {
              discoveryCwd = path.resolve(originalCwd, token);
              authoringArgs[index] = discoveryCwd;
              break;
            }
          }
        }
        const workspace = await resolveCatalogWorkspaceRoot({
          cwd: discoveryCwd,
          ...(explicitRoot === undefined ? {} : { explicitRoot: path.resolve(options.cwd ?? process.cwd(), explicitRoot) }),
          mode: 'existing',
        });
        authoringEnv = {
          ...authoringEnv,
          AW_AUTHORING_WORKSPACE_ROOT: workspace.workspaceRoot,
          AW_AUTHORING_WORKSPACE_ROOT_RESOLVED_FROM: workspace.workspaceRootResolvedFrom,
        };
        if (explicitRoot === undefined) authoringArgs.push('--workspace-root', workspace.workspaceRoot);
      }
      return runAuthoringScript({
        scriptName: authoringScript,
        args: authoringArgs,
        cwd: options.cwd ?? process.cwd(),
        env: authoringEnv,
        io,
        interruption: options.interruption,
      });
    }
  throw new Error('No authoring script is registered for this operation.');
}

function commandId(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) names.unshift(current.name());
  return names.join('.');
}

function configurePublicCommands(program: Command, options: CliRuntimeOptions, io: CliIo, exit: { exitCode: number }, writeLegacyDiagnostic: CliIo['stderr']): void {
  const find = (parent: Command, name: string): Command => {
    const result = parent.commands.find((entry) => entry.name() === name);
    if (!result) throw new Error(`Missing registered command: ${name}`);
    return result;
  };
  const plugin = find(program, 'plugin');
  const dev = find(program, 'dev');
  const devPlugin = find(dev, 'plugin');
  const catalog = find(dev, 'catalog');
  const source = find(program, 'source');
  const sourceUpdate = find(source, 'update');
  sourceUpdate.option('--primary', 'Make this source primary');
  const context = (name: string, raw: RawDiagnosticsOptions = {}) => createCliExecutionContext({ ...options, io, interactive: false, reporter: options.reporter ?? createNoopReporter(), diagnostics: toCliDiagnosticsOptions(name, raw, options.diagnostics) });
  const sourceStatus = find(source, 'status');
  sourceStatus.option('--remote', 'Check remote candidates without changing stored state');
  sourceStatus.action(async (id: string | undefined, raw: RawDiagnosticsOptions & { remote?: boolean }) => {
    const { projectReceipt } = await import('./output/receipt-projection.js');
    const { listCatalogSources } = await import('./commands/catalog-source.js');
    const { catalogSourceStatusCommand, catalogSourceRemoteStatusCommand } = await import('./commands/catalog-generation.js');
    const env = options.env ?? process.env;
    const action = context('source.status', raw);
    await runActionWithContext(action, async () => {
      const [observed, configured] = await Promise.all([
        raw.remote ? catalogSourceRemoteStatusCommand({
          sourceId: id, cliVersion: resolveCliVersion(), cwd: options.cwd, env,
          signal: action.signal, runtime: { debugLogger: action.debugLogger },
          onCheckProgress: ({ sourceId, status, durationMs }) => reportCliPhase(action.reporter, 'check-remote-source', status, { subject: sourceId, durationMs }),
        }) : catalogSourceStatusCommand({ sourceId: id, env, debugLogger: action.debugLogger }).then((status) => ({ ...status, remote: undefined })),
        listCatalogSources({ env }),
      ]);
      const result = { ...observed, primarySourceId: configured.primarySourceId, sources: observed.sources.map((source) => ({ ...source, configuration: configured.sources.find((entry) => entry.id === source.sourceId) ?? null })) };
      const remote = observed.remote;
      if (!remote) { io.result?.(result); return; }
      io.result?.(projectReceipt('source.status', { ...result, complete: remote.every((entry) => entry.checked) }));
    });
  });

  for (const name of ['install', 'remove', 'sync'] as const) {
    const cmd = plugin.command(name).argument(name === 'sync' ? '[plugins...]' : '<plugins...>');
    if (name !== 'sync') cmd.addOption(strictValueOption('--scope <scope>', 'Requirement or physical scope', ['user', 'project']).makeOptionMandatory());
    cmd.addOption(strictValueOption('--context <context>', 'User or current project context', ['user', 'project']))
      .option('--target <target>', 'Select an execution target', collectUniqueOption)
      .option('-y, --yes', 'Confirm the listed effects');
    if (name !== 'sync') cmd.addOption(strictValueOption('--only <mode>', 'Limit the effects', name === 'install' ? ['requirements'] : ['requirements', 'outputs']));
    if (name === 'remove') cmd.description('Remove requirements and owned output, including orphan dependencies')
      .option('--delete-config', 'Delete all local plugin configuration')
      .option('--keep-dependencies', 'Keep orphan dependency output during normal removal')
      .option('--force', 'Bypass the dependency guard; with --only outputs, recover provably owned damaged output');
    if (name !== 'remove') cmd.option('--script-timeout <ms>', 'Plugin script timeout');
    if (name === 'sync') cmd.option('--rebuild', 'Rebuild selected owned output').option('--refresh', 'Refresh required Catalog sources');
    cmd.action(async (plugins: string[], raw: Record<string, unknown>) => {
      const { runPublicLifecycle } = await import('./commands/public-lifecycle.js');
      const action = context(`plugin.${name}`, raw);
      io.result?.(await runActionWithContext(action, () => runPublicLifecycle(name, plugins, { ...raw, cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });
  }
  plugin.command('list').description('List available plugins or direct requirements')
    .option('--requested', 'List direct requirement roots')
    .addOption(strictValueOption('--scope <scope>', 'Requirement scope', ['user', 'project']))
    .action(async (raw: Record<string, unknown>) => {
      const { runPublicPluginList } = await import('./commands/public-plugin-query.js');
      const action = context('plugin.list', raw);
      io.result?.(await runActionWithContext(action, () => runPublicPluginList({ ...raw, cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });
  plugin.command('show').description('Show one plugin').argument('<plugin>')
    .action(async (selector: string, raw: RawDiagnosticsOptions) => {
      const { runPublicPluginShow } = await import('./commands/public-plugin-query.js');
      const action = context('plugin.show', raw);
      io.result?.(await runActionWithContext(action, () => runPublicPluginShow(selector, { cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });
  plugin.command('status').description('Inspect requirements, outputs, and coverage').argument('[plugins...]')
    .addOption(strictValueOption('--context <context>', 'Observation context', ['user', 'project']))
    .option('--observe-native', 'Start OpenCode when selected to observe plugin loading')
    .action(async (plugins: string[], raw: Record<string, unknown>) => {
      const { runPublicPluginStatus } = await import('./commands/public-plugin-query.js');
      const action = context('plugin.status', raw);
      io.result?.(await runActionWithContext(action, () => runPublicPluginStatus(plugins, { ...raw, cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });

  devPlugin.command('remove').description('Delete one owned plugin source tree').argument('<plugin>')
    .option('--workspace-root <path>', 'Catalog Workspace root').option('-y, --yes', 'Confirm source deletion');
  devPlugin.command('status').description('Check source plugin version policy').argument('[plugin]')
    .option('--all', 'Check all source plugins').option('--base <ref>', 'Git comparison base').option('--workspace-root <path>', 'Catalog Workspace root');
  find(devPlugin, 'build').option('-y, --yes', 'Confirm replacement of generated output');
  find(catalog, 'build').option('-y, --yes', 'Confirm replacement of generated output');
  const scriptRoutes: Record<string, string[]> = {
    'dev.plugin.create': ['plugin', 'init'], 'dev.plugin.validate': ['plugin', 'validate'],
    'dev.plugin.remove': ['plugin', 'remove'], 'dev.plugin.status': ['plugin', 'status'],
    'dev.skill.create': ['plugin', 'add-skill'], 'dev.skill.validate': ['skill', 'validate'],
  };
  const attach = (parent: Command): void => {
    for (const cmd of parent.commands) {
      const id = commandId(cmd);
      if (scriptRoutes[id]) cmd.action(async (...args: unknown[]) => {
        const { resolveCatalogWorkspaceRoot } = await import('./commands/catalog-workspace-resolution.js');
        const selected = args.at(-1) as Command;
        const raw = selected.opts();
        const tokens = [...scriptRoutes[id]!, ...(id === 'dev.skill.create' ? [String(raw.plugin)] : selected.args)];
        for (const option of selected.options) {
          const value = selected.getOptionValue(option.attributeName());
          if (['json', 'plugin', 'verbose', 'debug', 'logFile', 'color', 'progress'].includes(option.attributeName()) || value === undefined || value === false && !option.negate || value === true && option.negate) continue;
          tokens.push(option.long!);
          if (value !== true && !option.negate) tokens.push(String(value));
        }
        const hasProtocol = !['dev.plugin.create', 'dev.skill.create'].includes(id);
        if (hasProtocol) tokens.push('--json');
        if (['dev.plugin.remove', 'dev.plugin.status'].includes(id) && !raw.workspaceRoot) {
          const workspace = await resolveCatalogWorkspaceRoot({ cwd: options.cwd ?? process.cwd(), mode: 'existing', env: options.env });
          tokens.push('--workspace-root', workspace.workspaceRoot);
        }
        let protocol = '';
        const scriptStderr: string[] = [];
        exit.exitCode = await runAuthoringCliAdapter(tokens, { ...options, interactive: false, io: {
          stdout: (text) => { if (hasProtocol) protocol += text; else io.stderr(text); },
          stderr: (text) => { scriptStderr.push(text); },
        } });
        const hasReceipt = hasProtocol && Boolean(protocol.trim());
        // A failed fallback receipt incorporates the script's stderr as its
        // diagnostic. remove-plugin also mirrors its JSON failure on stderr.
        const writeScriptStderr = exit.exitCode !== 0 && (!hasReceipt || id === 'dev.plugin.remove')
          ? writeLegacyDiagnostic : io.stderr;
        for (const text of scriptStderr) writeScriptStderr(text);
        if (hasReceipt) {
          let value: unknown;
          try { value = JSON.parse(protocol); } catch { throw new Error('The authoring tool returned invalid structured output.'); }
          io.result?.(value);
        } else io.result?.({ ok: exit.exitCode === 0, pluginName: raw.plugin ?? selected.args[0], workspaceRoot: raw.workspaceRoot ?? options.cwd, ...(exit.exitCode ? { errors: [{ code: 'authoringFailed', message: scriptStderr.join('').trim() || 'The authoring tool did not complete.' }] } : {}) });
      });
      if (!cmd.options.some((option) => option.long === '--json')) cmd.option('-j, --json', 'Output one JSON result');
      const json = cmd.options.find((option) => option.long === '--json')!;
      json.makeOptionMandatory(false);
      if (!json.short) json.short = '-j';
      if (!cmd.options.some((option) => option.long === '--verbose')) cmd.option('-v, --verbose', 'Show additional details');
      if (!cmd.options.some((option) => option.long === '--debug')) cmd.option('-D, --debug', 'Write diagnostic logs');
      if (!cmd.options.some((option) => option.long === '--log-file')) cmd.option('--log-file <path>', 'Diagnostic log path');
      if (id !== 'command.run' && id !== 'internal' && !id.startsWith('internal.')) {
        cmd.option('--no-color', 'Disable ANSI colors');
        cmd.option('--no-progress', 'Disable intermediate progress');
      }
      attach(cmd);
    }
  };
  program.option('-j, --json', 'Output one JSON result').option('-v, --verbose', 'Show additional details').option('-D, --debug', 'Write diagnostic logs').option('--log-file <path>', 'Diagnostic log path').option('--no-color', 'Disable ANSI colors').option('--no-progress', 'Disable intermediate progress');
  program.command('tui').description('Open the interactive console').action(() => undefined);
  attach(program);
  program.hook('preAction', (_root, action) => { action.setOptionValue('json', true); });
}

function resolveRegisteredCommand(program: Command, argv: readonly string[]): { command: Command | null; index: number } {
  let current = program;
  let commandIndex = -1;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === '--') break;
    if (token.startsWith('-')) {
      const option = [...current.options, ...program.options].find((candidate) => candidate.long === token.split('=')[0] || candidate.short === token);
      if (option?.required && !token.includes('=')) index++;
      continue;
    }
    const child = current.commands.find((entry) => entry.name() === token);
    if (child) { current = child; commandIndex = index; }
    else if (current.commands.length === 0 || current.registeredArguments.length > 0) break;
    else return { command: null, index: commandIndex };
  }
  return { command: current, index: commandIndex };
}

function helpResult(program: Command, selected: Command): CommandResult {
  const displayOption = (option: Option) => option.attributeName() === 'color' || option.attributeName() === 'progress';
  const inherited = selected === program ? [] : program.options.filter((option) =>
    !displayOption(option) || !selected.options.some((own) => own.attributeName() === option.attributeName()));
  const options = [...selected.options, ...inherited].filter((option) => commandId(selected) !== 'command.run' || !displayOption(option));
  return commandResult('help', {
    command: commandId(selected) || 'aw', description: selected.description(),
    arguments: selected.registeredArguments.map((argument) => ({ name: argument.name(), required: argument.required, variadic: argument.variadic, description: argument.description })),
    options: options.map((option) => ({ flags: option.flags, description: option.description, required: option.mandatory, choices: option.argChoices ?? null, conflicts: [] })),
    commands: selected.commands.map((command) => ({ command: commandId(command), description: command.description() })),
    resultSchema: { schemaVersion: CLI_OUTPUT_SCHEMA_VERSION, statuses: ['success', 'partial', 'blocked', 'failed'] },
    rules: commandId(selected) === 'plugin.install' ? ['--scope is required.', '--only requirements cannot use --target or --script-timeout.'] : commandId(selected) === 'plugin.remove' ? ['--scope is required.', '--only outputs requires --target.', '--force cannot use --only requirements.', '--keep-dependencies cannot use --only.', '--delete-config cannot use --only.'] : [],
    effects: selected.options.some((option) => option.long === '--yes') ? ['Important effects require --yes.'] : [],
    examples: [selected === program ? ['aw', 'plugin', 'list'] : ['aw', ...commandId(selected).split('.'), '--help']],
  });
}

function scanPresentation(program: Command, argv: readonly string[]): { json: boolean; help: boolean; version: boolean; verbose: boolean; noColor: boolean; noProgress: boolean } {
  const result = { json: false, help: false, version: false, verbose: false, noColor: false, noProgress: false };
  let command = program;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === '--') break;
    if (!token.startsWith('-')) { command = command.commands.find((entry) => entry.name() === token) ?? command; continue; }
    const available = [...command.options, ...program.options];
    if (token.startsWith('--')) {
      const flag = token.split('=')[0]!;
      const option = available.find((entry) => entry.long === flag);
      if (flag === '--json') result.json = true;
      if (flag === '--verbose') result.verbose = true;
      if (flag === '--no-color') result.noColor = true;
      if (flag === '--no-progress') result.noProgress = true;
      if (flag === '--help') result.help = true;
      if (flag === '--version' && !option?.required) result.version = true;
      if (option?.required && !token.includes('=')) index++;
    } else {
      for (let offset = 1; offset < token.length; offset++) {
        const flag = `-${token[offset]}`;
        const option = available.find((entry) => entry.short === flag);
        if (flag === '-j') result.json = true;
        if (flag === '-v') result.verbose = true;
        if (flag === '-h') result.help = true;
        if (flag === '-V') result.version = true;
        if (option?.required) { if (offset === token.length - 1) index++; break; }
      }
    }
  }
  return result;
}

export async function runCli(argv: string[], options: CliRuntimeOptions = {}): Promise<number> {
  const interruption = createPublicCommandInterruption();
  const io = { ...createDefaultIo(), ...options.io };
  if (argv[0] === 'internal' && argv[1] === 'cursor-workspace-open') {
    const { runCursorWorkspaceHookCli } = await import('./platforms/cursor-workspace-hook.js');
    return runCursorWorkspaceHookCli(argv.slice(2), { cwd: options.cwd ?? process.cwd(), env: options.env,
      stdin: options.stdin ?? process.stdin, stdout: io.stdout, stderr: io.stderr });
  }
  const delimiter = argv.indexOf('--');
  const awArgs = delimiter < 0 ? argv : argv.slice(0, delimiter);
  const context = createCliExecutionContext({ ...options, io });
  let receipt: unknown;
  const stderr: Array<{ kind: 'log' | 'legacy-diagnostic'; text: string }> = [];
  const bufferLog = (text: string): void => { stderr.push({ kind: 'log', text }); };
  const progress = createCliProgressController(io.stderr, options.reporter);
  const commandOptions: CliRuntimeOptions = { ...options, interactive: false, reporter: progress.reporter, io: {
    stdout: bufferLog, stderr: bufferLog, result: (value) => { receipt = value; },
  } };
  const program = buildProgram(commandOptions, (text) => { stderr.push({ kind: 'legacy-diagnostic', text }); });
  const presentation = scanPresentation(program, awArgs);
  const json = presentation.json;
  const verbose = presentation.verbose || options.diagnostics?.verbose === true;
  const capabilities = resolveTerminalCapabilities({ options, env: options.env ?? process.env, noColor: presentation.noColor, json });
  const resolvedCommand = resolveRegisteredCommand(program, awArgs);
  const selected = resolvedCommand.command;
  const id = selected && selected !== program ? commandId(selected) : null;
  const controlledInterrupt = ['plugin.install', 'plugin.remove', 'plugin.sync', 'plugin.config.apply', 'plugin.config.suggestions',
    'dev.plugin.create', 'dev.plugin.validate', 'dev.plugin.remove', 'dev.plugin.status',
    'dev.skill.create', 'dev.skill.validate'].includes(id ?? '');
  if (controlledInterrupt) {
    commandOptions.interruption = interruption;
    commandOptions.signal = (id === 'plugin.config.apply' || id === 'plugin.config.suggestions') && options.signal
      ? AbortSignal.any([options.signal, interruption.signal]) : interruption.signal;
  }
  if (id === 'command.run' && (presentation.noColor || presentation.noProgress)) {
    // This path owns child stdio and does not use the public result protocol.
    io.stderr(`aw: invalidArguments: Unknown option ${presentation.noColor ? '--no-color' : '--no-progress'}.\n`);
    return 2;
  }
  if (id === 'command.run' && !awArgs.some((arg) => arg === '--help' || arg === '-h')) {
    const prefix = argv.slice(0, resolvedCommand.index).filter((arg) => arg !== 'command');
    const { runManagedCommandCli } = await import('./commands/managed-commands.js');
    return runManagedCommandCli(['run', ...prefix, ...argv.slice(resolvedCommand.index + 1)],
      { ...context, interactive: false }, { cliEntry: fileURLToPath(import.meta.url), cliVersion: program.version()! });
  }
  let confirmation: Confirmation | null = null;
  const emit = (result: CommandResult<object>, invalid = false): number => {
    progress.finish();
    if (result.diagnostics.some((diagnostic) => diagnostic.code === 'catalogWorkspaceMissing')) {
      const workspaceRoot = selected?.getOptionValue('workspaceRoot');
      result.nextActions = result.nextActions.filter((action) => action.kind !== 'command'
        || action.argv.slice(0, 4).join(' ') !== 'aw dev catalog create');
      result.nextActions.push({ kind: 'command',
        argv: ['aw', 'dev', 'catalog', 'create', ...(typeof workspaceRoot === 'string' ? ['--workspace-root', workspaceRoot] : [])],
        reason: 'Create a Catalog Workspace explicitly before running authoring commands.', requiresConfirmation: false });
    }
    interruption.cleanupFailed ||= result.diagnostics.some((entry) => entry.code === 'processCleanupUnconfirmed');
    if (interruption.exitCode || interruption.cleanupFailed) {
      const code = interruption.cleanupFailed ? 'processCleanupUnconfirmed' : 'operationInterrupted';
      if (!result.diagnostics.some((entry) => entry.code === code && !entry.subject)) {
        result.diagnostics.push({ code, severity: 'error', message: interruption.cleanupFailed
          ? 'Process cleanup could not be confirmed.'
          : 'The command was interrupted. Completed changes are retained in the result.' });
      }
    }
    io.stdout(json ? `${JSON.stringify(result)}\n` : renderPublicResult(result, {
      verbose, color: capabilities.colorStdout, tty: capabilities.stdoutIsTty, width: capabilities.stdoutColumns,
    }));
    if (json) for (const diagnostic of result.diagnostics) io.stderr(`${diagnostic.code}: ${diagnostic.message}\n`);
    if (json ? options.diagnostics?.verbose || awArgs.includes('--verbose') : verbose) {
      for (const { kind, text } of stderr) {
        if (json || (kind === 'log' && text.trim())) io.stderr(`${safePublicMessage(text.trim())}\n`);
      }
    }
    return interruption.cleanupFailed ? 1 : interruption.exitCode ?? publicExitCode(result, invalid);
  };
  if (presentation.version) return emit(commandResult('version', { version: program.version()!, resultSchemaVersion: CLI_OUTPUT_SCHEMA_VERSION }));
  if (selected && presentation.help || argv.length === 0 && !context.interactive || selected === program && json) {
    const target = selected ?? program;
    if (!json) { target.configureOutput({ writeOut: io.stdout }); target.outputHelp(); return 0; }
    return emit(helpResult(program, target));
  }
  let bareOptions: RawDiagnosticsOptions | null;
  try { bareOptions = parseBareConsoleOptions(argv); }
  catch { return emit(commandResult(null, {}, { status: 'failed', diagnostics: [{ code: 'invalidArguments', severity: 'error', message: 'A diagnostic option requires a value.' }] }), true); }
  if (bareOptions !== null || id === 'tui') {
    if (id === 'tui') {
      try { await program.parseAsync(['node', 'aw', ...argv]); }
      catch { return emit(commandResult('tui', {}, { status: 'failed', diagnostics: [{ code: 'invalidArguments', severity: 'error', message: 'Invalid TUI arguments.' }] }), true); }
    }
    if (json) return emit(commandResult('tui', {}, { status: 'failed', diagnostics: [{ code: 'invalidOptionCombination', severity: 'error', message: 'tui cannot use --json.' }] }), true);
    if (!context.interactive) return emit(commandResult('tui', {}, { status: 'blocked', diagnostics: [{ code: 'interactiveTerminalRequired', severity: 'error', message: 'The TUI requires an interactive terminal.' }] }));
    const tuiContext = createCliExecutionContext({ ...options, io, interruption,
      signal: options.signal ? AbortSignal.any([options.signal, interruption.signal]) : interruption.signal, diagnostics: toCliDiagnosticsOptions('console', bareOptions ?? {}, options.diagnostics) });
    const stopListening = interruption.listen();
    try { return await runActionWithContext(tuiContext, async () => {
      const { runConsoleController } = await import('./commands/console.js');
      const code = await runConsoleController(tuiContext);
      if (interruption.cleanupFailed) {
        io.stderr('processCleanupUnconfirmed: Process cleanup could not be confirmed.\n');
        return 1;
      }
      return interruption.exitCode ?? code;
    }); }
    catch (error) { return emit(commandResult('tui', {}, { status: 'failed', diagnostics: [{ code: 'tuiFailed', severity: 'error', message: safePublicMessage(error instanceof Error ? error.message : String(error)) }] })); }
    finally { stopListening(); }
  }
  // Only these adapters carry cancellation through every long-running child.
  // Other routes retain Node's normal signal termination until their domain
  // runner provides the same cleanup contract. Managed run and TUI exited above.
  const stopListening = controlledInterrupt ? interruption.listen() : () => undefined;
  const progressMode = resolveCliProgressMode({
    json, verbose, noProgress: presentation.noProgress, capabilities,
    bypass: presentation.help || presentation.version || !isPublicResultCommandId(id),
  });
  const unregisterProgressCleanup = progressMode.kind === 'tty'
    ? registerBeforeSignalExit(() => progress.finish()) : () => undefined;
  progress.activate(progressMode);
  let authorPhase: { phase: CliPhase; subject?: string; started: number } | undefined;
  const authorPhases: Partial<Record<PublicResultCommandId, CliPhase>> = {
    'dev.plugin.build': 'build-plugin', 'dev.plugin.test': 'test-plugin',
    'dev.catalog.build': 'build-catalog', 'dev.catalog.publish.plan': 'publish-plan',
    'dev.catalog.publish.apply': 'publish-apply', 'dev.review.prepare': 'prepare-review',
    'dev.eval.prepare': 'prepare-eval',
  };
  const completeAuthorPhase = (failed: boolean): void => {
    if (!authorPhase) return;
    reportCliPhase(progress.reporter, authorPhase.phase, failed ? 'fail' : 'done', {
      subject: authorPhase.subject, durationMs: performance.now() - authorPhase.started,
    });
    authorPhase = undefined;
  };
  try {
    program.hook('preAction', (_root, command) => {
      interruption.signal.throwIfAborted();
      const raw = command.opts();
      const current = commandId(command);
      if (current === 'dev.eval.prepare') for (const field of ['runs', 'timeoutMs']) if (raw[field] !== undefined && (!/^[1-9][0-9]*$/u.test(raw[field]) || !Number.isSafeInteger(Number(raw[field])))) throw new WriteCommandRequestError(`${field} must be a positive safe integer.`);
      if (current === 'dev.plugin.capabilities' && raw.surface !== undefined) normalizeWriteRequest(() => parsePluginCapabilitySurface(raw.surface));
      if (current === 'dev.catalog.version') {
        const version = command.args[0];
        if (version && raw.bump) throw new WriteCommandRequestError('Choose an exact version or --bump, not both.');
        if (raw.bump && !['patch', 'minor', 'major'].includes(raw.bump)) throw new WriteCommandRequestError('--bump must be patch, minor, or major.');
        if (version && !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-beta\.(0|[1-9][0-9]*))?$/u.test(version)) throw new WriteCommandRequestError('Use a stable version or x.y.z-beta.N.');
      }
      if (current === 'source.add' && ((raw.git === undefined) === (raw.path === undefined))) throw new WriteCommandRequestError('Choose exactly one of --git or --path.');
      if (current === 'source.update' && awArgs.includes('--auto-check') && awArgs.includes('--no-auto-check')) throw new WriteCommandRequestError('--auto-check cannot use --no-auto-check.');
      if (current === 'source.update' && raw.subdir !== undefined && awArgs.includes('--no-subdir') && awArgs.some((arg) => arg === '--subdir' || arg.startsWith('--subdir='))) throw new WriteCommandRequestError('--subdir cannot use --no-subdir.');
      if (current === 'plugin.config.set' && [raw.valueJson !== undefined, raw.valueStdin === true, raw.preset !== undefined].filter(Boolean).length !== 1) throw new WriteCommandRequestError('Choose exactly one of --value-json, --value-stdin, or --preset.');
      let effect: Confirmation['effects'][number] | undefined;
      if (current === 'dev.plugin.remove') effect = { code: 'deletePluginSource', message: 'Delete the selected plugin source tree.', subject: { pluginId: command.args[0] }, impact: 'selected-scope' };
      if (current === 'dev.catalog.publish.apply' && !/^sha256:[0-9a-f]{64}$/u.test(raw.expectedPlanDigest ?? '')) throw new WriteCommandRequestError('Use the exact --expected-plan-digest returned by dev catalog publish plan.');
      if (current === 'dev.catalog.publish.apply') effect = { code: 'publishRemote', message: 'Publish the prepared Catalog to the remote.', impact: 'shared' };
      if ((current === 'dev.catalog.build' || current === 'dev.plugin.build') && raw.force) effect = { code: 'removeOwnedOutput', message: 'Replace existing generated output.', impact: 'selected-scope' };
      if (effect) {
        confirmation = { required: true, provided: raw.yes === true, effects: [effect] };
        if (!raw.yes) throw Object.assign(new Error('Repeat the command with --yes to confirm the listed effects.'), { code: 'confirmationRequired' });
      }
      const phase = isPublicResultCommandId(current) ? authorPhases[current] : undefined;
      if (phase) {
        const name = command.args[0];
        const subject = (phase === 'build-plugin' || phase === 'test-plugin') && typeof name === 'string'
          && /^[a-z0-9][a-z0-9-]*$/u.test(name) ? name : undefined;
        authorPhase = { phase, subject, started: performance.now() };
        reportCliPhase(progress.reporter, phase, 'start', { subject });
      }
    });
    await program.parseAsync(['node', 'aw', ...argv]);
    const exitCode = (program as Command & { __awCommandExitState: { exitCode: number } }).__awCommandExitState.exitCode;
    if (receipt === undefined) {
      if (selected?.commands.length) return emit(helpResult(program, selected));
      throw new Error('The command did not return a result.');
    }
    const actionReceipt = receipt && typeof receipt === 'object' ? receipt as { ok?: boolean; valid?: boolean } : {};
    completeAuthorPhase(exitCode !== 0 || actionReceipt.ok === false || actionReceipt.valid === false);
    progress.finish();
    if (id === 'dev.plugin.test' && receipt && typeof receipt === 'object') {
      const logs = receipt as { stdout?: unknown; stderr?: unknown };
      if (typeof logs.stdout === 'string') io.stderr(redactString(logs.stdout));
      if (typeof logs.stderr === 'string') io.stderr(redactString(logs.stderr));
    }
    const result = isCommandResult(receipt) ? receipt
      : (await import('./output/receipt-projection.js')).projectReceipt(
        id!, receipt, { yes: awArgs.includes('--yes') || awArgs.includes('-y'), exitCode, confirmation },
      );
    if (result.status === 'success' && ['dev.plugin.create', 'dev.skill.create'].includes(id!)) {
      const data = result.data as Record<string, unknown>;
      const name = typeof data.pluginName === 'string' ? data.pluginName : selected?.args[0];
      if (name) for (const action of ['validate', 'test', 'build']) result.nextActions.push({ kind: 'command', argv: ['aw', 'dev', 'plugin', action, `plugins/${name}`], reason: 'Check and build the new source.', requiresConfirmation: false });
      result.nextActions.push({ kind: 'command', argv: ['aw', 'dev', 'catalog', 'build'], reason: 'Build the Catalog after checking the source.', requiresConfirmation: false });
    }
    const invalid = id === 'plugin.config.suggestions' ? exitCode === 2
      : result.diagnostics.some((diagnostic) => /invalidArguments|invalidOption|missingArgument|sensitiveConfigInputUnsupported/u.test(diagnostic.code));
    if (invalid && result.status !== 'partial') { result.status = 'failed'; result.data = {}; }
    return emit(result, invalid);
  } catch (error) {
    completeAuthorPhase(true);
    if (error instanceof CommanderError && error.exitCode === 0) return emit(helpResult(program, selected ?? program));
    const argumentError = error instanceof CommanderError || error instanceof WriteCommandRequestError;
    const raw = id?.startsWith('plugin.config.') && !(error instanceof CommanderError) && !(error instanceof WriteCommandRequestError)
      ? await configMutationFailure(error, options.env ?? process.env, options.cwd ?? process.cwd())
      : error as { code?: string; message?: string };
    const invalidOption = id !== 'plugin.config.suggestions'
      && (error instanceof InvalidArgumentError || error instanceof CommanderError && error.code === 'commander.invalidArgument');
    const code = argumentError ? invalidOption ? 'invalidOptionValue' : 'invalidArguments' : raw.code ?? catalogGenerationErrorCode(error);
    const blocked = code === 'confirmationRequired' || /unavailable|missing|stale|conflict|unsupported|identityMismatch/iu.test(code);
    let message = raw.message ?? 'The operation failed.';
    if (error instanceof CommanderError) {
      const field = raw.message?.match(/--([a-z][a-z-]*)/u)?.[1];
      if (error.code === 'commander.unknownOption') message = field ? `Unknown option --${field}.` : 'Unknown option.';
      else if (error.code === 'commander.unknownCommand') message = 'Unknown command.';
      else if (error.code === 'commander.invalidArgument') message = field ? `Invalid value for --${field}.` : 'Invalid argument value.';
      else if (error.code === 'commander.excessArguments') message = 'Too many positional arguments.';
    }
    const preparedConfirmation = (error as { confirmation?: Confirmation })?.confirmation ?? confirmation;
    const unknownAuthoringChanges = (error as { authoringChanges?: unknown })?.authoringChanges === 'unknown';
    const data = { ...(preparedConfirmation ? { confirmation: preparedConfirmation } : {}), ...(unknownAuthoringChanges ? { changes: 'unknown' } : {}) };
    const failure = commandResult(isPublicResultCommandId(id) ? id : null, data, { status: unknownAuthoringChanges ? 'partial' : blocked ? 'blocked' : 'failed', diagnostics: [{ code, severity: 'error', message: safePublicMessage(message, code), ...(code === 'invalidOptionValue' ? { subject: { field: raw.message?.match(/--([a-z][a-z-]*)/u)?.[1] ?? 'option' } } : {}) }], nextActions: code === 'confirmationRequired' ? [{ kind: 'manual', message: 'Review the effects and repeat the command with --yes.' }] : [] });
    // Existing schema v2 also identifies a *registered command group* when
    // argument parsing fails before reaching a leaf. Never echo raw argv.
    if (!isPublicResultCommandId(id)) failure.command = id;
    return emit(failure, argumentError);
  } finally {
    progress.finish();
    unregisterProgressCleanup();
    stopListening();
  }
}

export async function main(
  argv = process.argv.slice(2),
  options: CliRuntimeOptions = {},
): Promise<number> {
  return runCli(argv, options);
}

export function runExecutableCli(): void {
  const stderr = process.stderr;
  let stderrClosed = false;
  // Standard streams can emit EPIPE asynchronously without becoming
  // non-writable. A disappearing diagnostic/progress reader must not
  // invalidate the command's stdout or domain outcome.
  stderr.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    stderrClosed = true;
  });
  void withNativeCliInterruption(() => main(undefined, {
    promptOutputSink: stderr,
    io: { stderr: (text) => { if (!stderrClosed) stderr.write(text); } },
  })).then((exitCode) => {
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  });
}

const currentEntryPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;

if (invokedPath === currentEntryPath) runExecutableCli();
