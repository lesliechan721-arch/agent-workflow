#!/usr/bin/env node

import { createPublicCommandInterruption } from './commands/public-interruption.js';
import { CLI_OUTPUT_SCHEMA_VERSION, commandResult, isCommandResult, publicExitCode, safePublicMessage, type CommandResult, type Confirmation } from './output/public-result.js';
import type { SourceStatusData } from './ui/ui-contract.js';
import type { ConfigLayerError } from './utils/config-platforms.js';
import { EVAL_FORWARD_COMMANDS, PROGRESS_COMMANDS, isPublicResultCommandId, type PublicResultCommandId } from './output/public-command-ids.js';
import { resolveCliProgressMode } from './output/cli-progress-mode.js';
import type { CliProgressController } from './output/cli-progress.js';
import { resolveTerminalCapabilities } from './output/render/terminal.js';
import { reportCliPhase, withCliPhase, type CliPhase, type CommandReporter } from './output/model.js';
import fs from 'node:fs';
import path from 'node:path';
import type { PublicCommandInterruption } from './commands/public-interruption.js';
import { fileURLToPath } from 'node:url';
import { registerBeforeSignalExit, withNativeCliInterruption } from './utils/native-cli-interruption.js';

import { Argument, Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import {
  isPluginLocaleTag, PLATFORM_TARGETS, PLUGIN_AUTHORING_CAPABILITY_SURFACES,
} from '@lesliechan721/aw-plugin-core/cli-metadata';

import type { CatalogSourceMutationReceipt } from './commands/catalog-source.js';
import type {
  CliExecutionContext,
  CliExecutionContextInput,
  CliIo,
  CommandDiagnosticsInput,
} from './commands/runtime.js';
import {
  parseContextValue,
  parsePlatformTargetValue,
  parseScopeValue,
  resolveScriptTimeoutMs,
} from './commands/options.js';
import { createNoopReporter } from './output/reporter.js';
import { redactString } from './output/redact.js';
import { resolveCliPackageRoot } from './utils/cli-package-root.js';
import type { ConfigApplyInterruptedError, ConfigLayerPatch, MultiLayerConfigPatchPayload } from './utils/plugin-config-write.js';
import { assertStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';
import type { ResolvedConfigPlugin } from './utils/multi-source-catalog.js';
import type { CatalogOperationContext, CatalogPreparationReadScope } from './utils/catalog-operation-context.js';
import type { AwHomeMutationToken } from './utils/aw-home-mutation-lock.js';
import type { ConfigMutationCommand, PlatformTarget, Scope } from './types.js';
import type { ReviewInspectionPlatform, ReviewInspectionView } from './commands/review-inspection.js';
import type { RecoveryReceipt } from './recovery/receipt.js';
import { registerManagedCommandCli } from './commands/managed-command-registration.js';
import { AW_EXIT_CODES, AW_SIGNAL_EXIT_CODES, COMMAND_HELP, GLOBAL_OPTION_SPECS } from './commands/help-metadata.js';
import { renderHelpText, type HelpData } from './output/render/help-text.js';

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
type ProgramOptions = CliRuntimeOptions & {
  operationProgress?: import('./output/progress-jsonl.js').OperationProgress;
  explicitJson?: boolean;
  uiContext?: CliExecutionContext;
  getUiContext?: () => Promise<CliExecutionContext>;
};
const receiptSinks = new WeakMap<(text: string) => void, (value: unknown) => void>();
const PLUGIN_SCRIPT_TIMEOUT_HELP = 'Override the plugin script timeout in milliseconds for renderers and fragment providers';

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

function localeOption(): Option {
  return new Option('--locale <tag>', 'Plugin display language').argParser((value: string, previous?: string) => {
    if (previous !== undefined || !isPluginLocaleTag(value)) throw new InvalidArgumentError('Expected one short BCP-47 language tag.');
    return value;
  });
}

function collectUniqueOption(value: string, previous: string[] = []): string[] {
  return previous.includes(value) ? previous : [...previous, value];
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

interface RawSourceMutationOptions extends RawDiagnosticsOptions {
  yes?: boolean;
  json?: boolean;
  dryRun?: boolean;
  scriptTimeout?: string;
}

interface RawConfigOptions extends RawDiagnosticsOptions {
  dryRun?: boolean;
  profile?: string;
  profileDraftStdin?: boolean;
  locale?: string;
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
  dryRun?: boolean;
  command: ConfigMutationCommand;
  plugin?: string;
}

async function configMutationFailure(
  error: unknown,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ code: string; message: string; configWrite: 'notStarted' | 'failed' | 'succeeded'; apply?: ConfigApplyInterruptedError['apply'] }> {
  const { ConfigApplyInterruptedError, configWriteStateForError } = await import('./utils/plugin-config-write.js');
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
  return { ...await configFailureDiagnostic(error, env, cwd, 'configMutationFailed'), configWrite };
}

async function configFailureDiagnostic(error: unknown, env: NodeJS.ProcessEnv, cwd: string,
  fallback: 'configReadFailed' | 'configMutationFailed'): Promise<{ code: string; message: string }> {
  const { catalogPublicationFailure } = await import('./commands/catalog-publication-inspection.js');
  const message = catalogPublicationFailure({
    error,
    env,
    sensitiveRoots: [cwd],
  }).message;
  if (message.includes('Usage:')) return { code: 'invalidArguments', message };
  const { catalogGenerationErrorCode } = await import('./utils/catalog-generation-error.js');
  const generationCode = catalogGenerationErrorCode(error);
  if (generationCode === 'catalogGenerationUnavailable'
    || generationCode === 'catalogGenerationSourceMissing') {
    return { code: 'catalogSourceUnavailable', message };
  }
  if (generationCode !== 'catalogGenerationFailed') return { code: generationCode, message };
  const explicitCode = (error as { code?: unknown })?.code;
  if (typeof explicitCode === 'string' && /^[A-Za-z][A-Za-z0-9]*$/u.test(explicitCode)) {
    return { code: explicitCode, message };
  }
  if (message.includes('legacyStateUnsupported')) return { code: 'legacyStateUnsupported', message };
  if (message.includes('sourceChanged')) return { code: 'sourceChanged', message };
  if (message.includes('sourceMissing')) return { code: 'sourceMissing', message };
  if (message.startsWith('Cannot resolve required catalog sources:')) {
    return { code: 'catalogSourceUnavailable', message };
  }
  const prefix = message.match(/^([A-Za-z][A-Za-z0-9]*):/u)?.[1];
  return { code: prefix ?? fallback, message };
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
    ...(request.dryRun && { dryRun: true }),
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

async function readUtf8Stdin(stdin: NodeJS.ReadableStream, strict = false): Promise<string> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of stdin as AsyncIterable<string | Buffer | Uint8Array>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
      if (typeof chunk !== 'string') chunk.fill(0);
    }
    const bytes = Buffer.concat(chunks);
    try { return strict ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8'); }
    finally { bytes.fill(0); }
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

async function readJsonStdin(stdin: NodeJS.ReadableStream, kind: string): Promise<unknown> {
  let input: unknown;
  try {
    const text = await readUtf8Stdin(stdin, true);
    const { parseUniqueJson } = await import('./utils/strict-json.js');
    input = parseUniqueJson(text);
  }
  catch { throw new WriteCommandRequestError(`Expected a single UTF-8 JSON ${kind} on stdin.`); }
  return input;
}

async function profileReadOptions(raw: RawConfigOptions, stdin: NodeJS.ReadableStream) {
  return { profileId: raw.profile, profileDraft: raw.profileDraftStdin ? await readJsonStdin(stdin, 'profile draft') : undefined };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLayerPatch(input: unknown): Required<ConfigLayerPatch> {
  if (!isObject(input) || Object.keys(input).some(key => key !== 'set' && key !== 'unset')) {
    throw new WriteCommandRequestError('A configuration patch accepts only set and unset.');
  }
  const { set: updates = {}, unset: removeKeys = [] } = input;
  if (!isObject(updates) || !Array.isArray(removeKeys) || removeKeys.some(key => typeof key !== 'string')) {
    throw new WriteCommandRequestError('Expected an object for set and a list of field names for unset.');
  }
  const keys = [...Object.keys(updates), ...removeKeys];
  if (!keys.length || keys.some(key => !key.trim()) || new Set(keys).size !== keys.length) {
    throw new WriteCommandRequestError('Specify at least one configuration field and use each field only once.');
  }
  return { set: updates, unset: removeKeys };
}

async function readConfigPatch(stdin: NodeJS.ReadableStream, platform?: PlatformTarget) {
  const input = await readJsonStdin(stdin, 'patch');
  if (!isObject(input) || !Object.hasOwn(input, 'layers')) {
    const { set: updates, unset: removeKeys } = parseLayerPatch(input);
    return { updates, removeKeys };
  }
  const { layers } = input;
  if (platform || Object.keys(input).length !== 1 || !isObject(layers)
    || Object.keys(layers).some(key => key !== 'common' && key !== 'platforms')) {
    throw new WriteCommandRequestError('Use layers.common or layers.platforms without --platform or other top-level keys.');
  }
  const result: MultiLayerConfigPatchPayload = { layers: {} };
  if (Object.hasOwn(layers, 'common')) result.layers.common = parseLayerPatch(layers.common);
  if (Object.hasOwn(layers, 'platforms')) {
    if (!isObject(layers.platforms)) throw new WriteCommandRequestError('Expected a map of platform patches.');
    const platforms: NonNullable<MultiLayerConfigPatchPayload['layers']['platforms']> = {};
    for (const [key, patch] of Object.entries(layers.platforms)) {
      const target = PLATFORM_TARGETS.find(value => value === key);
      if (!target) throw new WriteCommandRequestError('Use a supported target name in layers.platforms.');
      platforms[target] = parseLayerPatch(patch);
    }
    if (Object.keys(platforms).length) result.layers.platforms = platforms;
  }
  if (!Object.keys(result.layers).length) throw new WriteCommandRequestError('Specify at least one configuration layer.');
  return result;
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
  catalogReadScope: CatalogPreparationReadScope;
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
  const catalog = await options.catalogReadScope.resolveManifestOnly({
    sourceIds: [parsed.sourceId],
    env: options.context.env,
  });
  const source = catalog.sources.find((entry) => entry.sourceId === parsed.sourceId);
  if (!source?.resolution) {
    throw source?.error ?? new Error(`Catalog source "${parsed.sourceId}" is unavailable.`);
  }
  const currentSource = source.resolution;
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
  configurableLayers?: import('./utils/config-platforms.js').ConfigLayer[];
  presentation?: import('./types.js').PluginConfigPresentation;
  i18n?: import('./types.js').LocaleResolutionMeta;
  warnings?: import('./output/public-result.js').Diagnostic[];
  result: Awaited<ReturnType<typeof resolveConfigRead>>;
}> {
  const { findConfigFieldEntry, resolveConfigRead } = await import('./utils/plugin-config.js');
  const { assertCatalogSourceReferencesSupported, inventoryLegacyConfigReferences } = await import('./utils/catalog-source-references.js');
  const { withResolvedConfigPlugin } = await import('./utils/multi-source-catalog.js');
  const { CatalogPreparationReadScope } = await import('./utils/catalog-operation-context.js');
  if (!options.schemaOnly) {
    const inventory = await inventoryLegacyConfigReferences({
      cwd: options.context.cwd,
      env: options.context.env,
      scope: options.rawOptions.context === 'project' ? 'project' : 'user',
    });
    assertCatalogSourceReferencesSupported(inventory);
  }
  const { env, signal } = options.context;
  const catalogReadScope = new CatalogPreparationReadScope({ env, signal });
  return withResolvedConfigPlugin({
    selector: options.selector,
    cliVersion: resolveCliVersion(),
    env, signal, catalogReadScope,
    consume: async ({ pluginId, source, plugin, catalogReadScope }) => {
      const { assertPluginConfigPlatform, resolveConfigurableLayers } = await import('./utils/config-platforms.js');
      const { observePreferences } = await import('./intent/deployment-preferences.js');
      assertPluginConfigPlatform(plugin.manifest, options.rawOptions.platform as PlatformTarget | undefined);
      const result = await resolveConfigRead({
        ...await profileReadOptions(options.rawOptions, options.context.stdin),
        schemaOnly: options.schemaOnly,
        pluginName: plugin.manifest.name,
        plugin,
        scope: options.rawOptions.context === 'project' ? 'project' : 'user',
        platform: options.rawOptions.platform as PlatformTarget | undefined,
        cwd: options.context.cwd,
        env,
        catalogSource: source,
        catalogReadScope,
      });
      if (options.key !== undefined) {
        const field = findConfigFieldEntry(result.fields, options.key);
        if (!field) {
          const { compilePluginConfigDefinition } = await import('@lesliechan721/aw-plugin-core/manifest');
          if (compilePluginConfigDefinition(plugin.manifest.config,
            options.rawOptions.platform as PlatformTarget | undefined).fields[options.key] === undefined) {
            throw new Error(`Unknown config key "${options.key}".`);
          }
        }
        if (field) result.fields = [field];
      }
      const layer = options.schemaOnly && plugin.manifest.config
        ? (await import('@lesliechan721/aw-plugin-core/manifest')).selectPluginConfigLayer(plugin.manifest.config, result.platform) : undefined;
      const localized = options.schemaOnly && options.rawOptions.locale
        ? await (await import('./utils/plugin-locale.js')).readPluginLocale(plugin, options.rawOptions.locale, { layer, platform: result.platform })
        : undefined;
      if (localized?.layer) result.fieldDefinitions = localized.layer.fields;
      const preferences = await observePreferences({ scope: 'user', cwd: options.context.cwd, env });
      return {
        pluginName: plugin.manifest.name,
        pluginId,
        sourceId: source.sourceId,
        sourceIdentity: source.sourceIdentity,
        configurableLayers: preferences.state === 'valid' || preferences.state === 'absent'
          ? resolveConfigurableLayers(pluginId, plugin.manifest, preferences) : undefined,
        presentation: (localized?.layer ?? layer)?.presentation,
        i18n: localized?.i18n,
        warnings: localized?.warnings,
        result,
      };
    },
  }).catch(async (error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('does not exist in the required catalog source set')) throw error;
    const stored = await resolveStoredOnlyConfigIdentity({
      selector: options.selector,
      context: options.context,
      catalogReadScope,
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
  dryRun?: boolean;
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

function recoveryRuntime(
  context: CliExecutionContext,
  directCli: boolean,
  progress?: ProgramOptions['operationProgress'],
) {
  return {
    ...context,
    onInstallPlan: progress?.onInstallPlan,
    onInstallTargetState: progress?.onInstallTargetState,
    directCli,
  };
}

async function runActionWithContext<T>(
  context: CliExecutionContext,
  action: () => Promise<T>,
): Promise<T> {
  const { emitCommandEvent } = await import('./commands/runtime.js');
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

export function buildProgram(
  options: ProgramOptions = {},
  legacyDiagnosticSink?: CliIo['stderr'],
): Command {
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

  const createActionContext = async (
    commandName: string,
    rawOptions: RawDiagnosticsOptions,
  ): Promise<CliExecutionContext> => {
    const { createCliExecutionContext } = await import('./commands/runtime.js');
    return createCliExecutionContext({
      ...options,
      cwd,
      env,
      io,
      interactive: false,
      reporter: options.reporter ?? createNoopReporter(),
      diagnostics: toCliDiagnosticsOptions(commandName, rawOptions, options.diagnostics),
    });
  };

  if (io.result) receiptSinks.set(io.stdout, io.result);
  // All command metadata is registered before presentation flags are
  // resolved. Actions import their implementations when invoked.
  const cliVersion = resolveCliVersion();
  const program = new Command().enablePositionalOptions();
  program
    .name('aw')
    .version(cliVersion, '-V, --version', 'Show the current AW CLI version')
    .helpOption('-h, --help', 'Show command help')
    .configureHelp({ formatHelp: (selected) => renderHelpText(buildHelpData(program, selected)) })
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.stdout(text),
      writeErr: (text) => writeLegacyDiagnostic(text),
      outputError: (text, write) => write(text),
    });

  const dev = program.command('dev');
  const devPlugin = dev.command('plugin');
  const plugin = program.command('plugin');

  program.command('ui')
    .option('--port <port>', 'Listen on a port from 1024 to 65535 (default: random)')
    .option('--cwd <dir>', 'Start in this directory')
    .option('--no-open', 'Print the session URL without opening a browser')
    .action(async (raw) => {
      if (options.explicitJson) throw new WriteCommandRequestError('aw ui does not support --json.');
      const { runUi } = await import('./commands/ui.js');
      const uiContext = options.uiContext
        ?? (options.getUiContext ? await options.getUiContext()
          : (await import('./commands/runtime.js')).createCliExecutionContext(options));
      commandExitState.exitCode = await runUi(raw, uiContext, cliVersion);
    });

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

  const self = program.command('self');
  const update = self.command('update');
  const channel = () => strictValueOption('--channel <channel>', 'Select the release channel', ['auto', 'latest', 'beta']).default('auto');
  const updateRuntime = () => ({
    ...options, env, packageRoot: resolveCliPackageRoot(), currentVersion: cliVersion, progress: options.operationProgress,
  });
  update.command('check')
    .addOption(channel())
    .option('--cached', 'Read the local cache without contacting the registry')
    .action(async raw => {
      const { checkUpdate } = await import('./commands/self-update.js');
      io.result?.(await checkUpdate(updateRuntime(), raw));
    });
  update.command('config')
    .addOption(strictValueOption('--auto-update <mode>', 'Enable or disable automatic updates in the web console', ['on', 'off']))
    .action(async raw => {
      const { updatePreferences } = await import('./commands/self-update.js');
      io.result?.(await updatePreferences(env, raw.autoUpdate));
    });
  update.command('apply')
    .addOption(channel())
    .option('--dry-run', 'Preview the update without installing')
    .option('-y, --yes', 'Confirm the global installation')
    .option('--auto', 'Require automatic updates to be enabled')
    .action(async raw => {
      if (raw.dryRun && raw.yes) throw new WriteCommandRequestError('Choose --dry-run or --yes.');
      const { applyUpdate } = await import('./commands/self-update.js');
      io.result?.(await applyUpdate(updateRuntime(), raw));
    });

  self
    .command('describe')
    .action(async () => {
      const { describeCurrentAw } = await import('./commands/aw-capabilities.js');
      writeJsonReceipt(io.stdout, describeCurrentAw(resolveCliVersion()));
    });

  self
    .command('check')
    .option('--from <path>', 'start discovery from this file or directory')
    .action(async (rawOptions: { from?: string }) => {
      const { checkCurrentAw } = await import('./commands/aw-capabilities.js');
      const result = await checkCurrentAw({
        awVersion: resolveCliVersion(),
        from: path.resolve(cwd, rawOptions.from ?? '.'),
      });
      writeJsonReceipt(io.stdout, result);
      commandExitState.exitCode = result.ok ? 0 : 1;
    });

  // Advertise the choices while keeping the existing domain error receipt.
  const authoringSurfaceOption = new Option('--surface <surface>', 'Select one manifest authoring surface');
  authoringSurfaceOption.argChoices = [...PLUGIN_AUTHORING_CAPABILITY_SURFACES];
  devPlugin
    .command('capabilities')
    .addOption(authoringSurfaceOption)
    .action(async (rawOptions: { surface?: string; json?: boolean }) => {
      try {
        const { getPluginCapabilitiesResult, parsePluginCapabilitySurface } = await import('./commands/plugin-capabilities.js');
        const surface = rawOptions.surface === undefined
          ? undefined
          : parsePluginCapabilitySurface(rawOptions.surface);
        const result = getPluginCapabilitiesResult({
          awVersion: resolveCliVersion(),
          ...(surface ? { surface } : {}),
        });
        writeJsonReceipt(io.stdout, result);
      } catch (error) {
        writeLine(io.stderr, error instanceof Error ? error.message : String(error));
        commandExitState.exitCode = 1;
      }
    });

  devPlugin
    .command('requirements')
    .argument('<plugin-directory>')
    .option('--workspace-root <root>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)')
    .option('--add <capability>', 'add one declared AW capability')
    .option('--remove <capability>', 'remove one declared AW capability')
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

  const skill = dev.command('skill');

  const evaluation = dev.command('eval');
  evaluation.command('materialize')
    .addOption(strictValueOption('--platform <target>', 'Platform target profile', PLATFORM_TARGETS).makeOptionMandatory())
    .addOption(strictValueOption('--scope <scope>', 'artifact scope', ['user', 'project']).makeOptionMandatory())
    .addOption(strictValueOption('--plugins <names>', 'comma-separated Workspace plugin names'))
    .option('--plugin <name>', 'include a Workspace plugin', collectUniqueOption, [])
    .option('--ablate-skill <name>', 'remove a Skill from every projection', collectUniqueOption, [])
    .addOption(strictValueOption('--config <file>', 'non-sensitive JSON overrides keyed by plugin name'))
    .addOption(strictValueOption('--workspace-root <root>', 'Catalog Workspace root'))
    .addOption(strictValueOption('--runtime-mode <mode>', 'template runtime mode',
      ['static', 'executable-aw-home', 'offline-export']).default('static'))
    .addOption(strictValueOption('--out <new-dir>', 'new output directory').makeOptionMandatory())
    .action(async (options: import('./commands/skill-eval.js').EvalMaterializeOptions) => {
      const { materializeEval } = await import('./commands/skill-eval.js');
      const result = await materializeEval(options, cwd, env);
      writeJsonReceipt(io.stdout, result);
      commandExitState.exitCode = publicExitCode(result, result.diagnostics.some(({ code }) => code === 'invalidArguments'));
    });

  for (const [name, description] of Object.entries(EVAL_FORWARD_COMMANDS)) {
    evaluation.command(name).description(description);
  }

  const review = dev.command('review');
  const reviewConfigDescription = 'review config JSON file keyed by plugin name ({ "<plugin>": { "<key>": <value> } })';

  review
    .command('inspect')
    .argument('<target>')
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
    .addOption(strictValueOption('--config <file>', reviewConfigDescription))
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
        writeJsonReceipt(io.stdout, receipt);
        commandExitState.exitCode = 0;
      } catch (error) {
        const receipt = createReviewInspectionFailure(error);
        writeJsonReceipt(io.stdout, receipt);
        commandExitState.exitCode = getReviewInspectionExitCode(error);
      }
    });

  review
    .command('prepare')
    .argument('<target>')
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
    .addOption(strictValueOption('--config <file>', reviewConfigDescription))
    .addOption(strictValueOption('--out <new-dir>', 'new output directory').makeOptionMandatory())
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
      writeJsonReceipt(io.stdout, result.receipt);
      commandExitState.exitCode = result.exitCode;
    });

  skill
    .command('export')
    .argument('<plugin>')
    .addOption(strictValueOption('--platform <target>', 'Platform target profile', PLATFORM_TARGETS).makeOptionMandatory())
    .addOption(strictValueOption('-s, --scope <scope>', 'artifact scope', ['user', 'project']).makeOptionMandatory())
    .requiredOption('--out <dir>', 'output directory')
    .option('--skill <name...>', 'write only selected Skill names')
    .action(async (selector: string, rawOptions: {
      scope: string;
      platform: PlatformTarget;
      out: string;
      skill?: string[];
      json?: boolean;
    }) => {
      const { materializePortableSkillsToDirectory, PortableCommandError } = await import('./portable/commands.js');
      const { AwCapabilityUnsupportedError } = await import('./commands/aw-capabilities.js');
      const context = await createActionContext('skill:materialize', {});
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
        writeJsonReceipt(io.stdout, receipt);
      } catch (error) {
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
    .argument('<plugin-name>')
    .option('--description <text>', 'Plugin description')
    .option('--display-name <text>', 'human-facing plugin display name')
    .option('--short-description <text>', 'short plugin UI description')
    .option('--skill-name <name>', 'initial static Skill name')
    .option('--skill-description <text>', 'Initial Skill goal and discovery description. Required unless --no-skills is used.')
    .option('--skill-short-description <text>', 'initial Skill UI summary (1-64 characters)')
    .option('--skill-invocation <mode>', 'Skill invocation mode (model, manual, or claude-model-only)')
    .option('--version <semver>', 'Initial stable plugin version')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--no-skills', 'create the plugin without a skills directory')
    .option('--with-mcp', 'add a minimal .mcp.json', false)
    .option('--with-config-api', 'add AW config schema and helper', false);

  skill
    .command('create')
    .requiredOption('--plugin <name>', 'Plugin that owns the Skill')
    .option('--skill-name <name>', 'New static Skill name')
    .option('--skill-description <text>', 'Skill goal and discovery description')
    .option('--skill-short-description <text>', 'Skill UI summary (1-64 characters)')
    .option('--skill-invocation <mode>', 'Skill invocation mode (model, manual, or claude-model-only)')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)');

  devPlugin
    .command('validate')
    .argument('<plugin-directory>')
    .option('--strict-agent-skills', 'allow only Agent Skills portable core frontmatter', false)
    .option('--claude-skill-profile <profile>', 'Claude frontmatter profile (current or minimum for Claude 2.1.88)')
    .option('--version-base <git-ref>', 'Git base for production bundle comparison')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)');

  devPlugin
    .command('test')
    .argument('<plugin-directory>')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)')
    .option('--native-mode <mode>', 'Native tool mode (fixture, installed, or source-candidate)')
    .option('--native-context <path>', 'explicit tool context JSON for fixture or source-candidate mode')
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
    .argument('<plugin-directory>')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from plugin directory)')
    .option('--out <path>', 'output path inside the Catalog Workspace')
    .option('--force', 'replace an existing generated output', false)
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
    .argument('<skill-directory>')
    .option(
      '--frontmatter-profile <profile>',
      'Frontmatter profile (portable-agent-skills, claude-2.1.88, or claude-current)',
    )
    .option('--codex-metadata <policy>', 'Codex metadata policy (required, optional, or ignore)');

  const catalog = dev.command('catalog');

  catalog
    .command('create')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor, then Git worktree root, then current directory)')
    .option('--owner-name <name>', 'catalog owner name')
    .option('--owner-url <url>', 'catalog owner URL')
    .option('--display-name <name>', 'catalog display name')
    .option('--catalog-version <version>', 'Initial stable or x.y.z-beta.N Catalog version')
    .option('--force', 'repair a matching managed Catalog Workspace scaffold', false)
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
    .argument('[version]')
    .option('--bump <level>', 'bump the stable SemVer base: patch, minor, or major')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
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
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--out <path>', 'output path inside the Catalog Workspace')
    .option('--force', 'replace an existing generated output', false)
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
    .argument('<snapshot-directory>')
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
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .action(async (rawOptions: {
      workspaceRoot?: string;
      json?: boolean;
    }) => {
      const { getCatalogStatus } = await import('./commands/catalog-status.js');
      const receipt = await getCatalogStatus({
        cwd,
        workspaceRoot: rawOptions.workspaceRoot,
        env,
      });
      writeJsonReceipt(io.stdout, receipt);
      commandExitState.exitCode = receipt.ok ? 0 : 1;
    });

  catalog
    .command('init-ci')
    .requiredOption('--provider <name>', 'CI provider (github)')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
    .option('--branch <name>', 'Dedicated Catalog publication branch')
    .option('--tag-pattern <pattern>', 'GitHub release tag pattern')
    .option('--force', 'overwrite an existing workflow')
    .option('-y, --yes', 'confirm overwriting an existing workflow')
    .action(async (raw: {
      provider: string; workspaceRoot?: string; branch?: string; tagPattern?: string; force?: boolean; yes?: boolean;
    }) => {
      const { runCatalogInitCi } = await import('./commands/catalog-init-ci.js');
      writeJsonReceipt(io.stdout, await runCatalogInitCi({ ...raw, cwd, env, cliVersion: resolveCliVersion() }));
    });

  const catalogPublish = catalog.command('publish');

  catalogPublish
    .command('ci')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
    .option('--remote <name>', 'Git remote (default: origin, otherwise sole remote)')
    .option('--branch <name>', 'Dedicated Catalog publication branch')
    .option('--expected-tag <tag>', 'Release tag whose version must match the Catalog')
    .option('--dry-run', 'verify publication without saving or pushing a plan')
    .option('-y, --yes', 'authorize publishing the Catalog')
    .action(async (raw: {
      workspaceRoot?: string; remote?: string; branch?: string; expectedTag?: string; dryRun?: boolean; yes?: boolean;
    }) => {
      const { runCatalogPublishCi } = await import('./commands/catalog-publish.js');
      writeJsonReceipt(io.stdout, await runCatalogPublishCi({ ...raw, cwd, env }));
    });

  catalogPublish
    .command('plan')
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--remote <name>', 'Git remote (default: origin, otherwise sole remote; explicit if ambiguous)')
    .option('--branch <name>', 'Dedicated Catalog branch')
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
        writeJsonReceipt(io.stdout, result);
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
    .option('--workspace-root <path>', 'Catalog Workspace root (default: nearest ancestor from current directory)')
    .option('--remote <name>', 'Git remote (default: origin, otherwise sole remote; explicit if ambiguous)')
    .option('--branch <name>', 'Dedicated Catalog branch')
    .requiredOption('--expected-plan-digest <sha256>', 'exact plan digest returned by catalog publish plan')
    .option('-y, --yes', 'confirm publication without a prompt', false)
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
        const context = await createActionContext('catalog:publish:apply', {});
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
        writeJsonReceipt(io.stdout, result);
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

  const catalogDev = dev.command('source');

  catalogDev
    .command('activate')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
    .option('--source-id <id>', 'explicit managed source ID')
    .option('--primary', 'make the development source primary', false)
    .option('--force-build', 'rebuild a current snapshot', false)
    .option('-y, --yes', 'confirm affected or unknown source references', false)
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
    .command('sync')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
    .option('--force-build', 'rebuild a current snapshot')
    .option('-y, --yes', 'confirm affected or unknown source references')
    .action(async (raw: { workspaceRoot?: string; forceBuild?: boolean; yes?: boolean }) => {
      const { syncCatalogDevSource } = await import('./commands/catalog-dev-source.js');
      writeJsonReceipt(io.stdout, await syncCatalogDevSource({ ...raw, cwd, env, cliVersion: resolveCliVersion() }));
    });

  catalogDev
    .command('status')
    .option('--workspace-root <path>', 'explicit Catalog Workspace root')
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

  const catalogSource = program.command('source');
  const sourceMutation = (name: string) => catalogSource.command(name)
    .argument('<id>')
    .addOption(new Option('--dry-run', 'Preview the impact without saving or activating a source').conflicts('yes'))
    .option('--script-timeout <ms>', PLUGIN_SCRIPT_TIMEOUT_HELP)
    .hook('preAction', (_parent, command) => {
      // Source preflights inspect metadata only. Git transport has its own timeout.
      normalizeWriteRequest(() => resolveScriptTimeoutMs(command.opts()));
    });

  const writeCatalogSourceFailure = async (
    command: CatalogSourceMutationReceipt['command'],
    sourceId: string,
    json: boolean,
    error: unknown,
    sensitiveRoots: readonly string[] = [],
    dryRun = false,
  ): Promise<void> => {
    if (error instanceof WriteCommandRequestError) throw error;
    // Source diagnostics are needed only on failure, outside the help and version paths.
    const { sanitizeCatalogSourceError } = await import('./utils/catalog-public-error.js');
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
        ...(dryRun ? { dryRun, confirmation: null } : {}),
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

  const writeCatalogGenerationFailure = async (
    command: 'catalog:source:sync' | 'catalog:source:status',
    sourceId: string | undefined,
    json: boolean,
    error: unknown,
    dryRun = false,
  ): Promise<void> => {
    const { catalogGenerationErrorCode } = await import('./utils/catalog-generation-error.js');
    const { sanitizeCatalogSourceError } = await import('./utils/catalog-public-error.js');
    const failure = sanitizeCatalogSourceError(error, env) as Error & {
      impact?: import('./types.js').CatalogSourceImpact;
    };
    const message = redactString(failure.message);
    if (json) {
      writeJsonReceipt(io.stdout, {
        ...(dryRun ? { dryRun, activeChanged: false, confirmation: null } : {}),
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
    error: unknown,
    dryRun = false,
  ): Promise<void> => {
    const { projectReceipt } = await import('./output/receipt-projection.js');
    const { ConfigLayerError } = await import('./utils/config-platforms.js');
    const { buildConfigMutationReceipt } = await import('./utils/plugin-config-write.js');
    const failure = await configMutationFailure(error, env, cwd);
    if (failure.code.startsWith('profile') && failure.configWrite === 'notStarted') {
      const result = projectReceipt(command === 'config:edit' ? 'plugin.config.patch' : `plugin.${command.replace(':', '.')}`,
        { ok: false, pluginId: plugin, configWrite: failure.configWrite, errors: [failure], dryRun }, { exitCode: 3 });
      writeJsonReceipt(io.stdout, result);
      commandExitState.exitCode = 3;
      return;
    }
    if (error instanceof ConfigLayerError) {
      const result = projectReceipt(command === 'config:edit' ? 'plugin.config.patch' : `plugin.${command.replace(':', '.')}`, buildConfigMutationReceipt(command, {
        ok: false, overallState: 'failed', configWrite: failure.configWrite, ...(dryRun && { dryRun }),
        ...(plugin ? { pluginId: plugin } : {}),
        errors: [{ code: error.code, message: error.message }],
      }));
      result.status = 'blocked';
      writeJsonReceipt(io.stdout, configLayerRecoveryResult(result, error, plugin));
      commandExitState.exitCode = publicExitCode(result);
      return;
    }
    const { confirmation, onlyConfirmationRequired } = (error ?? {}) as { confirmation?: Confirmation; onlyConfirmationRequired?: boolean };
    if (confirmation) {
      writeJsonReceipt(io.stdout, { command, ok: false, pluginId: plugin, configWrite: failure.configWrite,
        confirmation, confirmationRetryAllowed: onlyConfirmationRequired === true, errors: [failure] });
      commandExitState.exitCode = 3;
      return;
    }
    await writeConfigMutationFailureReceipt(io.stdout, {
      command, dryRun,
      ...(plugin ? { plugin } : {}),
    }, failure);
    writeLine(writeLegacyDiagnostic, failure.message);
    commandExitState.exitCode = failure.code === 'invalidArguments' ? 2
      : ['configSchemaUnavailable', 'schemaUnavailable', 'configUnavailable', 'requiredConfigMissing'].includes(failure.code) ? 3 : 1;
  };

  const withResolvedConfigMutationPlugin = async <T>(
    context: CliExecutionContext,
    selector: string,
    consume: (
      resolution: ResolvedConfigPlugin,
      awHomeMutationToken: AwHomeMutationToken | undefined,
      catalogOperationContext?: CatalogOperationContext,
    ) => Promise<T> | T,
    options: { dryRun?: boolean; validationMode: 'manifest-only' | 'transport'; retainCompletedResultOnAbort?: true },
  ) => {
    const { parsePluginId, withResolvedCatalogPlugin, withResolvedConfigPlugin } = await import('./utils/multi-source-catalog.js');
    const { CatalogPreparationReadScope } = await import('./utils/catalog-operation-context.js');
    const { withAwHomeMutationLock } = await import('./utils/aw-home-mutation-lock.js');
    const parsed = parsePluginId(selector);
    const { env, signal } = context;
    const resolve = async (awHomeMutationToken?: AwHomeMutationToken) => {
      const catalogReadScope = new CatalogPreparationReadScope({ env, signal, mutationToken: awHomeMutationToken });
      const resolutionOptions = {
        selector, cliVersion: resolveCliVersion(), env, signal, catalogReadScope,
        retainCompletedResultOnAbort: options.retainCompletedResultOnAbort,
      };
      if (options.validationMode === 'manifest-only') {
        const { readCatalogSourcesConfigSnapshot } = await import('./utils/catalog-sources.js');
        const configSnapshot = await readCatalogSourcesConfigSnapshot(env);
        if (parsed.sourceId && !configSnapshot.config.sources.some((source) => source.id === parsed.sourceId)) {
          const { CatalogGenerationError } = await import('./utils/catalog-generation-error.js');
          throw new CatalogGenerationError({
            code: 'catalogGenerationSourceMissing',
            sourceId: parsed.sourceId,
            message: `Catalog source "${parsed.sourceId}" is not configured.`,
          });
        }
        let started = false;
        return withResolvedConfigPlugin({
          ...resolutionOptions, configSnapshot,
          consume: (resolution) => {
            started = true;
            return consume(resolution, awHomeMutationToken);
          },
        }).catch((error: unknown) => {
          // The strict writer previously reported the underlying Active source error.
          if (!started && error instanceof AggregateError && error.errors.length) throw error.errors[0];
          throw error;
        });
      }
      const catalogOperationContext = await catalogReadScope.resolve({
        ...(parsed.sourceId ? { sourceIds: [parsed.sourceId] } : {}),
      }, true);
      return withResolvedCatalogPlugin({
        ...resolutionOptions,
        operationContext: catalogOperationContext,
        consume: (resolution) => consume(
          { ...resolution, catalogReadScope },
          awHomeMutationToken,
          catalogOperationContext,
        ),
      });
    };
    if (options.dryRun) return resolve();
    return withAwHomeMutationLock({ env, signal, action: resolve,
      onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status) });
  };

  sourceMutation('sync')
    .option('--replace-damaged', 'replace a damaged Active entry with the current candidate', false)
    .option('-y, --yes', 'confirm affected, unknown, or damaged Active replacement impact', false)
    .action(async (id: string, rawOptions: RawSourceMutationOptions & {
      replaceDamaged?: boolean;
    }) => {
      const { syncCatalogSourceCommand, previewCatalogSourceSync } = await import('./commands/catalog-generation.js');
      const sync = rawOptions.dryRun ? previewCatalogSourceSync : syncCatalogSourceCommand;
      try {
        const context = await createActionContext('source.sync', rawOptions);
        const result = await runActionWithContext(context, () => withCliPhase(context.reporter, rawOptions.dryRun ? 'check-remote-source' : 'sync-source', () => sync({
          signal: context.signal,
          sourceId: id,
          cliVersion: resolveCliVersion(),
          cwd,
          impactConfirmed: rawOptions.yes === true,
          replaceDamaged: rawOptions.replaceDamaged === true,
          env,
          runtime: { debugLogger: context.debugLogger, onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status) },
        }), { subject: id }));
        writeJsonReceipt(io.stdout, {
          ...result,
          ...(rawOptions.dryRun ? { dryRun: true, replaceDamaged: rawOptions.replaceDamaged } : {}),
          command: 'catalog:source:sync',
          ok: true,
        });
      } catch (error) {
        await writeCatalogGenerationFailure(
          'catalog:source:sync',
          id,
          rawOptions.json === true,
          error,
          rawOptions.dryRun,
        );
      }
    });

  catalogSource
    .command('status')
    .argument('[id]')
    .action(async (id: string | undefined, rawOptions: { json?: boolean }) => {
      const { catalogSourceStatusCommand } = await import('./commands/catalog-generation.js');
      try {
        const result = await catalogSourceStatusCommand({ sourceId: id, env });
        writeJsonReceipt(io.stdout, result);
      } catch (error) {
        await writeCatalogGenerationFailure(
          'catalog:source:status',
          id,
          rawOptions.json === true,
          error,
        );
      }
    });

  sourceMutation('add')
    .addOption(new Option('--git <url>', 'add a Git catalog source'))
    .addOption(new Option('--path <path>', 'add a local path catalog source'))
    .addOption(new Option('--ref <ref>', 'use an explicit Git ref'))
    .addOption(new Option('--default-ref', 'select the Git ref from the CLI release channel'))
    .option('--subdir <path>', 'use a catalog snapshot below the Git repository root')
    .option('--no-auto-check', 'disable automatic update checks for this source')
    .option('--primary', 'make this source primary', false)
    .option('-y, --yes', 'confirm affected or unknown primary source references', false)
    .action(async (id: string, rawOptions: RawSourceMutationOptions & {
      git?: string;
      path?: string;
      ref?: string;
      defaultRef?: boolean;
      subdir?: string;
      autoCheck?: boolean;
      primary?: boolean;
    }) => {
      const {
        addCatalogSourceCommand,
        preflightCatalogSourceMutation,
        explicitRefPolicy,
        sourceMutationConfirmation, sourceMutationPreview,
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
        const preview = source.primary || rawOptions.dryRun
          ? await preflightCatalogSourceMutation({
              request: { action: 'add', source }, cwd, env,
            })
          : undefined;
        if (rawOptions.dryRun && preview) return writeJsonReceipt(io.stdout, sourceMutationPreview(preview));
        const context = await createActionContext('source.add', rawOptions);
        options.operationProgress?.emit({ stage: 'source-sync', status: 'running' });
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
        writeJsonReceipt(io.stdout, { ...receipt, impact: preview?.references ?? null, confirmation: sourceMutationConfirmation(id, rawOptions.yes, preview) });
        for (const diagnostic of receipt.errors) writeLine(writeLegacyDiagnostic, `Warning: ${diagnostic.message}`);
      } catch (error) {
        await writeCatalogSourceFailure(
          'catalog:source:add',
          id,
          rawOptions.json === true,
          error,
          rawOptions.path === undefined ? [] : [rawOptions.path, path.resolve(cwd, rawOptions.path)],
          rawOptions.dryRun,
        );
      }
    });

  sourceMutation('update')
    .addOption(new Option('--git <url>', 'update a Git catalog URL'))
    .addOption(new Option('--path <path>', 'update a local catalog path'))
    .addOption(new Option('--ref <ref>', 'use an explicit Git ref'))
    .addOption(new Option('--default-ref', 'select the Git ref from the CLI release channel'))
    .addOption(new Option('--subdir <path>', 'update the Git catalog subdirectory'))
    .addOption(new Option('--no-subdir', 'remove the Git catalog subdirectory'))
    .addOption(new Option('--auto-check', 'enable automatic update checks for this source'))
    .addOption(new Option('--no-auto-check', 'disable automatic update checks for this source'))
    .option('-y, --yes', 'confirm a source identity change', false)
    .action(async (id: string, rawOptions: RawSourceMutationOptions & {
      git?: string;
      path?: string;
      ref?: string;
      defaultRef?: boolean;
      subdir?: string | false;
      autoCheck?: boolean;
      primary?: boolean;
    }) => {
      const {
        preflightCatalogSourceMutation,
        explicitRefPolicy,
        updateCatalogSourceCommand,
        sourceMutationConfirmation, sourceMutationPreview,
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
        if (rawOptions.dryRun) return writeJsonReceipt(io.stdout, sourceMutationPreview(preview));
        const context = await createActionContext('source.update', rawOptions);
        options.operationProgress?.emit({ stage: 'source-sync', status: 'running' });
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
        writeJsonReceipt(io.stdout, { ...receipt, impact: preview.references, confirmation: sourceMutationConfirmation(id, rawOptions.yes, preview) });
        for (const diagnostic of receipt.errors) writeLine(writeLegacyDiagnostic, `Warning: ${diagnostic.message}`);
      } catch (error) {
        await writeCatalogSourceFailure(
          'catalog:source:update',
          id,
          rawOptions.json === true,
          error,
          rawOptions.path === undefined ? [] : [rawOptions.path, path.resolve(cwd, rawOptions.path)],
          rawOptions.dryRun,
        );
      }
    });

  sourceMutation('remove')
    .option('-y, --yes', 'confirm affected or unknown source references', false)
    .action(async (id: string, rawOptions: RawSourceMutationOptions) => {
      const { preflightCatalogSourceMutation, removeCatalogSourceCommand, sourceMutationConfirmation, sourceMutationPreview } = await import('./commands/catalog-source.js');
      try {
        const preview = await preflightCatalogSourceMutation({ request: { action: 'remove', sourceId: id }, cwd, env });
        if (rawOptions.dryRun) return writeJsonReceipt(io.stdout, sourceMutationPreview(preview));
        const context = await createActionContext('source.remove', rawOptions);
        options.operationProgress?.emit({ stage: 'cleanup', status: 'running' });
        const receipt = await removeCatalogSourceCommand({
          runtime: { onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status) },
          sourceId: id,
          cwd,
          env,
          requireImpactConfirmation: true,
          confirmImpact: rawOptions.yes === true,
        });
        writeJsonReceipt(io.stdout, { ...receipt, impact: preview.references, confirmation: sourceMutationConfirmation(id, rawOptions.yes, preview) });
      } catch (error) {
        await writeCatalogSourceFailure('catalog:source:remove', id, rawOptions.json === true, error, [], rawOptions.dryRun);
      }
    });

  const catalogStore = program.command('cache');

  catalogStore
    .command('status')
    .action(async (rawOptions: RawDiagnosticsOptions & { json?: boolean }) => {
      const { catalogStoreErrorCode, catalogStoreStatus } = await import('./commands/catalog-store.js');
      try {
        const context = await createActionContext('cache.status', rawOptions);
        const result = await runActionWithContext(context, () => catalogStoreStatus({ env, onProgress: (event) => reportCliPhase(context.reporter, event.phase, event.status, event) }));
        writeJsonReceipt(io.stdout, result);
        commandExitState.exitCode = result.ok ? 0 : 1;
      } catch (error) {
        const { sanitizeCatalogSourceError } = await import('./utils/catalog-public-error.js');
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
    .action(async (rawOptions: RawDiagnosticsOptions & { dryRun?: boolean; yes?: boolean; json?: boolean }) => {
      const { catalogStoreErrorCode, catalogStorePrune } = await import('./commands/catalog-store.js');
      const dryRun = rawOptions.yes !== true;
      try {
        if (rawOptions.dryRun === true && rawOptions.yes === true) {
          throw Object.assign(new Error('catalog store prune cannot combine `--dry-run` and `--yes`.'), {
            code: 'invalidArguments',
          });
        }
        const context = await createActionContext('cache.prune', rawOptions);
        const result = await runActionWithContext(context, () => catalogStorePrune({ dryRun, env, onProgress: (event) => reportCliPhase(context.reporter, event.phase, event.status, event) }));
        writeJsonReceipt(io.stdout, result);
        commandExitState.exitCode = result.ok ? 0 : 1;
      } catch (error) {
        const { sanitizeCatalogSourceError } = await import('./utils/catalog-public-error.js');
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

  const contextualCommand = (command: Command): Command => command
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
    if (rawOptions.dryRun && !rawOptions.apply) throw new WriteCommandRequestError('Use --dry-run with --apply.');
    const context = await createActionContext(command, rawOptions);
    const result = await runActionWithContext(context, () => action(context));
    writeJsonReceipt(io.stdout, rawOptions.dryRun ? { ...result, dryRun: true } : result);
    commandExitState.exitCode = result.ok ? 0
      : result.errors.some((error) => error.code === 'invalidArguments') ? 2 : 1;
  };
  const validateTargetWorkContext = async (context: CliExecutionContext, rawOptions: RawRecoveryOptions): Promise<void> => {
    const { resolveWorkContext } = await import('./intent/work-context.js');
    if (rawOptions.scope === 'project' && rawOptions.context === 'user') {
      throw new WriteCommandRequestError('--scope project cannot be combined with --context user.');
    }
    await resolveWorkContext({ cwd: context.cwd, context: recoveryContext(rawOptions),
      ...(rawOptions.scope === undefined ? {} : { scope: recoveryScope(rawOptions) }) });
  };

  const previewPolicy = () => new Option('--dry-run', 'Preview --apply without saving the policy or changing outputs').conflicts('yes');
  const targets = program.command('target');
  const hostTarget = new Argument('<target>');
  hostTarget.argChoices = PLATFORM_TARGETS.filter(target => target !== 'generic');
  targets.command('recover-config').addArgument(hostTarget)
    .addOption(strictValueOption('--scope <scope>', 'Settings file scope', ['user', 'project']).makeOptionMandatory())
    .addOption(strictValueOption('--context <context>', 'Base for resolving relative settings paths', ['user', 'project']))
    .addOption(strictValueOption('--expected-path <path>', 'Require the resolved file to match this absolute path'))
    .option('--apply', 'Sync AW entries for this target and scope after recovery')
    .addOption(new Option('--dry-run', 'Inspect the file without moving it or applying changes').conflicts('yes'))
    .option('-y, --yes', 'Confirm the backup and reset')
    .option('--script-timeout <ms>', PLUGIN_SCRIPT_TIMEOUT_HELP)
    .action(async (name: string, raw: RawRecoveryOptions & { expectedPath?: string }) => {
      const { recoverHostConfig } = await import('./commands/host-config-recovery.js');
      const target = normalizeWriteRequest(() => parsePlatformTargetValue(name));
      const scope = recoveryScope(raw);
      const context = recoveryContext(raw);
      const scriptTimeoutMs = normalizeWriteRequest(() => resolveScriptTimeoutMs(raw));
      const action = await createActionContext('target.recover-config', raw);
      const result = await runActionWithContext(action, () => recoverHostConfig({
        target, scope, context, cwd, env, cliVersion, scriptTimeoutMs, expectedPath: raw.expectedPath,
        yes: raw.yes, dryRun: raw.dryRun, apply: raw.apply,
      }, { signal: action.signal, progress: options.operationProgress,
        syncRuntime: recoveryRuntime(action, true, options.operationProgress) }));
      writeJsonReceipt(io.stdout, result);
      commandExitState.exitCode = publicExitCode(result, result.diagnostics.some(entry => entry.code === 'invalidArguments'));
    });
  const targetIds = new Argument('[targets...]');
  targetIds.argChoices = [...PLATFORM_TARGETS];
  contextualCommand(targets.command('set').addArgument(targetIds))
    .addOption(previewPolicy())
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
        await validateTargetWorkContext(context, rawOptions);
        return targetsSet({ cwd: context.cwd, env: context.env, targets: normalized, dryRun: rawOptions.dryRun,
          context: recoveryContext(rawOptions), apply: rawOptions.apply, yes: rawOptions.yes,
          force: rawOptions.force,
          cliVersion: resolveCliVersion(), runtime: recoveryRuntime(context, true, options.operationProgress) });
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
      .addOption(previewPolicy())
      .addOption(strictValueOption('--target <target>', 'one canonical platform target', PLATFORM_TARGETS).makeOptionMandatory())
      .option('--apply', 'apply the saved exclusion policy in this work context', false)
      .option('-y, --yes', 'confirm reviewed output changes', false)
      .action(async (selector: string, rawOptions: RawRecoveryOptions & { target: string }) => {
        const { targetsChangeExclusion } = await import('./commands/targets-command.js');
        await runRecoveryAction(`targets:${action}`, rawOptions, async (context) => {
          await validateTargetWorkContext(context, rawOptions);
          return targetsChangeExclusion({ cwd: context.cwd, env: context.env, context: recoveryContext(rawOptions),
            selector, target: rawOptions.target, excluded: action === 'exclude', apply: rawOptions.apply, dryRun: rawOptions.dryRun,
            yes: rawOptions.yes, cliVersion: resolveCliVersion(), runtime: recoveryRuntime(context, true, options.operationProgress) });
        });
      });
  }

  const profiles = program.command('config').command('profile');
  for (const verb of ['list', 'show', 'save', 'copy', 'diff', 'update', 'edit', 'apply', 'prune', 'delete'] as const) {
    const entry = profiles.command(verb);
    if (verb === 'copy') entry.argument('<sourceId>').argument('<newId>');
    else if (verb !== 'list') entry.argument('<id>');
    if (verb === 'save' || verb === 'copy') entry
      .addOption(strictValueOption('--name <name>', 'Display name').makeOptionMandatory())
      .addOption(strictValueOption('--description <text>', 'Profile description'));
    if (verb === 'update' || verb === 'diff') entry
      .addOption(strictValueOption('--from <source>', 'Current settings (current) or a saved profile ID').makeOptionMandatory());
    if (verb === 'edit') entry.option('--create', 'Create a new profile')
      .requiredOption('--value-stdin', 'Read a complete profile document from stdin');
    if (verb === 'apply' || verb === 'prune' || verb === 'update' || verb === 'edit') entry
      .addOption(strictValueOption('--context <context>', 'Installation context', ['user', 'project']))
      .addOption(new Option('--dry-run', 'Preview the planned changes without writing').conflicts('yes'))
      .addOption(new Option('--no-apply', 'Save settings only').conflicts(['applyOnly', 'sync']));
    if (verb === 'apply' || verb === 'prune' || verb === 'update') entry
      .option('--apply-only', 'Refresh outputs only if the saved settings still match')
      .option('--sync', 'Allow reviewed plugin and command package upgrades');
    if (['delete', 'apply', 'prune', 'update', 'edit'].includes(verb)) entry.option('-y, --yes', 'Confirm reviewed changes');
    entry.action(async () => {
      const { runConfigProfile } = await import('./commands/config-profile.js');
      const raw = entry.opts<RawDiagnosticsOptions & import('./commands/config-profile.js').ProfileOptions>();
      const context = await createActionContext(`config.profile.${verb}`, raw);
      if (verb === 'copy') raw.newId = entry.args[1];
      const input = verb === 'edit' ? await readJsonStdin(context.stdin, 'profile') : undefined;
      const result = await runActionWithContext(context, () => runConfigProfile(verb, entry.args[0], raw, context, input,
        options.operationProgress));
      writeJsonReceipt(io.stdout, result);
      commandExitState.exitCode = publicExitCode(result);
    });
  }
  const config = plugin.command('config');
  const configCommand = (command: Command): Command => command
    .addOption(strictValueOption('--platform <target>', 'configuration platform; omitted means common', PLATFORM_TARGETS))
    .addOption(strictValueOption('--context <context>', 'definition and reference context', ['user', 'project']));
  const configMutation = (command: Command): Command => configCommand(command)
    .option('--apply', 'refresh existing affected outputs after saving', false)
    .option('--script-timeout <ms>', PLUGIN_SCRIPT_TIMEOUT_HELP)
    .option('-y, --yes', 'confirm reviewed output changes', false);
  const configContext = async (context: CliExecutionContext, rawOptions: RawConfigOptions, apply = rawOptions.apply === true) => {
    const { resolveWorkContext } = await import('./intent/work-context.js');
    const requested = rawOptions.context === undefined ? apply ? undefined : 'user'
      : normalizeWriteRequest(() => parseContextValue(rawOptions.context));
    const work = await resolveWorkContext({ cwd: context.cwd, context: requested });
    return work;
  };
  const configPlatform = (rawOptions: RawConfigOptions): PlatformTarget | undefined => rawOptions.platform === undefined
    ? undefined : normalizeWriteRequest(() => parsePlatformTargetValue(rawOptions.platform));

  const profileRead = (command: Command) => command
    .addOption(strictValueOption('--profile <id>', 'Read settings from a saved profile').conflicts('profileDraftStdin'))
    .option('--profile-draft-stdin', 'Read an unsaved JSON profile from stdin');
  profileRead(configCommand(config.command('suggestions')))
    .argument('<plugin>')
    .argument('<field-path>')
    .option('--dep <key=value>', 'override a dependency value', (value: string, previous: string[] = []) => [...previous, value])
    .addOption(strictValueOption('--timeout-ms <ms>', 'suggestion provider timeout in milliseconds'))
    .action(async (selector: string, field: string, rawOptions: RawConfigOptions & { dep?: string[]; timeoutMs?: string }) => {
      const { ConfigLayerError } = await import('./utils/config-platforms.js');
      const { CatalogPluginNotFoundError, parsePluginId, withResolvedConfigPlugin } = await import('./utils/multi-source-catalog.js');
      const {
        ConfigSuggestionArgumentError,
        parseConfigSuggestionDependencyOverrides,
        parseConfigSuggestionFieldPath,
        preparePluginConfigSuggestions,
      } = await import('./utils/plugin-config-suggestions.js');
      const command = 'plugin.config.suggestions';
      const context = await createActionContext(command, rawOptions);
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
        if (timeoutMs !== undefined) {
          const {
            CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS,
            CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS,
          } = await import('@lesliechan721/aw-plugin-core/manifest');
          if (!Number.isInteger(timeoutMs) || timeoutMs < CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS
            || timeoutMs > CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS) {
            throw new ConfigSuggestionArgumentError(`Use a decimal integer between ${CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS} and ${CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS} milliseconds.`);
          }
        }
        const work = await configContext(context, rawOptions, false);
        const profileView = await profileReadOptions(rawOptions, context.stdin);
        const result = await withCliPhase(context.reporter, 'load-suggestions', () => runActionWithContext(context, () => withResolvedConfigPlugin({
          selector, cliVersion: resolveCliVersion(), env: context.env, signal: context.signal,
          consume: async ({ plugin, source, catalogReadScope }) => {
            const prepared = await preparePluginConfigSuggestions({
              ...profileView, plugin, platform, context: work.context, cwd: context.cwd, env: context.env, fieldPath: parts,
              dependencyOverrides, timeoutMs, signal: context.signal, catalogSource: source, catalogReadScope,
            });
            const { status, items, message, diagnostics } = prepared.project(await prepared.run());
            const severity = status === 'unavailable' ? 'error' as const : status === 'ok' ? 'info' as const : 'warning' as const;
            const entries = status !== 'ok' && !diagnostics?.length ? [{
              code: status === 'unavailable' ? 'configSuggestionsUnavailable'
                : status === 'not-applicable' ? 'configSuggestionsNotApplicable' : 'configSuggestionsNoProbe',
              message: message || (status === 'unavailable' ? 'Suggestions are unavailable.'
                : status === 'not-applicable' ? 'Suggestions do not apply to this selection.' : 'No suggestion probe for this selection.'),
            }] : diagnostics ?? [];
            return commandResult(command, { pluginId: prepared.pluginId, fieldPath: prepared.fieldPath, layer: prepared.layer,
              provider: prepared.provider, providerPluginId: prepared.providerPluginId, kind: prepared.kind, status, items,
              ...(message === undefined ? {} : { message }), ...(diagnostics === undefined ? {} : { diagnostics }) }, {
              status: status === 'unavailable' ? 'failed' : 'success',
              diagnostics: entries.map((entry) => ({ ...entry, severity, subject: {
                pluginId: prepared.providerPluginId, ...(platform === undefined ? {} : { target: platform }), field,
              } })),
            });
          },
        })), { subject: parts.join('.'), layer: platform ?? 'common', failed: (value) => value.status === 'failed' || value.status === 'blocked' });
        writeJsonReceipt(io.stdout, result);
        commandExitState.exitCode = publicExitCode(result);
      } catch (error) {
        context.signal?.throwIfAborted();
        const { ConfigProfileError } = await import('./utils/plugin-config-profiles.js');
        if (error instanceof ConfigLayerError || error instanceof ConfigProfileError) {
          const result = commandResult(command, {}, { status: 'blocked', diagnostics: [{
            code: error.code, severity: 'error', message: error.message,
            subject: { pluginId: selector, ...(platform === undefined ? {} : { target: platform }), field },
          }], nextActions: error instanceof ConfigLayerError ? error.nextActions : [] });
          writeJsonReceipt(io.stdout, result);
          commandExitState.exitCode = publicExitCode(result);
          return;
        }
        const argumentError = error instanceof ConfigSuggestionArgumentError || error instanceof WriteCommandRequestError
          || error instanceof CatalogPluginNotFoundError;
        const { isCatalogMetadataInvalidError } = await import('./utils/catalog-generation-error.js');
        const catalogDamaged = isCatalogMetadataInvalidError(error);
        const result = commandResult(command, {}, { status: 'failed', diagnostics: [{
          code: argumentError ? 'invalidArguments' : 'configSuggestionsUnavailable', severity: 'error',
          message: error instanceof ConfigSuggestionArgumentError || error instanceof WriteCommandRequestError ? error.message
            : error instanceof CatalogPluginNotFoundError ? 'The selected plugin is not in the active Catalog.'
              : catalogDamaged ? 'The active Catalog plugin could not be verified. Run aw source sync to restore the source.'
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
    if (command === 'schema') entry.addOption(localeOption());
    if (command === 'get') profileRead(entry).argument('[key]');
    entry.action(async (...args: unknown[]) => {
      const { projectReceipt } = await import('./output/receipt-projection.js');
      const selector = args[0] as string;
      const key = command === 'get' ? args[1] as string | undefined : undefined;
      const rawOptions = args[command === 'get' ? 2 : 1] as RawConfigOptions;
      const context = await createActionContext(`config:${command}`, rawOptions);
      const work = await configContext(context, rawOptions);
      const resolved = await runActionWithContext(context, () => resolveMultiSourceConfigRead({
        selector, key, schemaOnly: command === 'schema', rawOptions: { ...rawOptions, context: work.context }, context,
      }));
      const result = projectReceipt(`plugin.config.${command}`, {
        ok: true, configSchemaVersion: 5, command: `config:${command}`,
        plugin: resolved.pluginName, pluginName: resolved.pluginName, pluginId: resolved.pluginId,
        sourceId: resolved.sourceId, sourceIdentity: resolved.sourceIdentity,
        ...(resolved.configurableLayers && { configurableLayers: resolved.configurableLayers }),
        context: work, platform: configPlatform(rawOptions) ?? 'common',
        ...(resolved.result.schema ? { schema: resolved.result.schema } : {}),
        ...(resolved.i18n ? { i18n: resolved.i18n, warnings: resolved.warnings } : {}),
        ...(resolved.presentation ? { presentation: resolved.presentation } : {}),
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
    });
  }

  for (const command of ['set', 'unset', 'patch'] as const) {
    const entry = configMutation(config.command(command).argument('<plugin>'));
    if (command === 'patch') entry.requiredOption('--value-stdin', 'read a JSON patch from stdin')
      .addOption(new Option('--dry-run', 'Validate the patch and preview any refresh without saving').conflicts('yes'));
    else entry.argument('<field>');
    if (command === 'set') entry
      .option('--value-json <json>', 'set an exact JSON value')
      .option('--value-stdin', 'read the exact string value until stdin EOF', false)
      .option('--preset <id>', 'use a declared preset');
    entry.action(async (selector: string, ...args: unknown[]) => {
      const key = command === 'patch' ? undefined : args[0] as string;
      const rawOptions = args[command === 'patch' ? 0 : 1] as RawConfigOptions;
      const receiptCommand = command === 'patch' ? 'config:edit' : `config:${command}` as const;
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
        preparePluginConfigWrite,
        buildConfigMutationReceipt,
        configApplyLayerFailure,
        disposePluginConfigApply,
      } = await import('./utils/plugin-config-write.js');
      const context = await createActionContext(`config:${command}`, rawOptions);
      let resolvedPluginId: string | undefined;
      try {
        let cleanupApplyError: ConfigLayerError | undefined;
        const work = await configContext(context, rawOptions);
        const platform = configPlatform(rawOptions);
        const scriptTimeoutMs = normalizeWriteRequest(() => resolveScriptTimeoutMs(rawOptions));
        const patch = command === 'patch' ? await readConfigPatch(context.stdin, platform) : undefined;
        if (patch && 'layers' in patch) {
          const { applyPluginConfigBatch } = await import('./utils/plugin-config-batch-write.js');
          const { ConfigProfileError } = await import('./utils/plugin-config-profiles.js');
          const receipt = await runActionWithContext(context, () => withResolvedConfigMutationPlugin(context, selector,
            async ({ pluginId, source, catalogReadScope }, awHomeMutationToken, operationContext) => {
              resolvedPluginId = pluginId;
              const location = { cwd: context.cwd, env: context.env, signal: context.signal };
              const result = await applyPluginConfigBatch({ ...location, progress: options.operationProgress, scriptTimeoutMs,
                ...(awHomeMutationToken ? { awHomeMutationToken } : { dryRun: true }),
                nativeCliRunner: context.nativeCliRunner, context: work.context, yes: rawOptions.yes,
                mode: rawOptions.apply ? 'apply' : 'save-only',
                patch: { ...location, ...patch, pluginId, sourceIdentity: source.sourceIdentity, catalogReadScope, operationContext },
              }).catch((error: unknown) => {
                if (error instanceof ConfigProfileError && error.code === 'profileSchemaInvalid') {
                  throw new WriteCommandRequestError('Check the configuration values, fields and references in each layer.');
                }
                throw error;
              });
              const errors = [...result.blockers, ...result.configWrite.failedPlugins];
              const ok = !errors.length && ['skipped', 'succeeded'].includes(result.apply.state);
              return { pluginId, sourceId: source.sourceId, scope: 'user', context: work, ok, errors,
                configWrite: result.configWrite.state, apply: result.apply, warnings: result.warnings, dryRun: result.dryRun,
                otherProjectsMayRequireSync: result.configWrite.writtenPlugins.length > 0,
                confirmation: result.confirmation ?? { required: false, provided: Boolean(rawOptions.yes), effects: [] },
                confirmationRetryAllowed: errors.length === 1 && errors[0]?.code === 'confirmationRequired',
                affectedFields: (['common', ...PLATFORM_TARGETS] as const).flatMap(layer => {
                  const change = layer === 'common' ? patch.layers.common : patch.layers.platforms?.[layer];
                  return [...Object.keys(change?.set ?? {}), ...change?.unset ?? []].map(key => ({
                    key, layer, action: Object.hasOwn(change?.set ?? {}, key) ? 'set' : 'unset', scope: 'user',
                  }));
                }),
              };
            }, { dryRun: rawOptions.dryRun, validationMode: rawOptions.apply ? 'transport' : 'manifest-only' }));
          writeJsonReceipt(io.stdout, receipt);
          commandExitState.exitCode = receipt.ok ? 0 : receipt.configWrite === 'notStarted' ? 3 : 1;
          return;
        }
        const removeKeys = patch?.removeKeys ?? (command === 'unset' ? [key!] : []);
        const setKeys = patch ? Object.keys(patch.updates) : command === 'set' ? [key!] : [];
        const cleanupOnly = !setKeys.length;
        const receipt = await runActionWithContext(context, () => withResolvedConfigMutationPlugin(
          context, selector, async ({ pluginId, source, plugin, catalogReadScope }, awHomeMutationToken, catalogOperationContext) => {
            resolvedPluginId = pluginId;
            assertPluginConfigPlatform(plugin.manifest, platform);
            const preferences = await observePreferences({ scope: 'user', cwd: context.cwd, env: context.env });
            if (!cleanupOnly || rawOptions.apply) {
              try { assertConfigLayerWritable(pluginId, plugin.manifest, preferences, platform); }
              catch (error) {
                if (!cleanupOnly || !(error instanceof ConfigLayerError)) throw error;
                cleanupApplyError = error;
              }
            }
            if (!plugin.manifest.config && !cleanupOnly) throw Object.assign(new Error(
              `configSchemaUnavailable: Plugin "${plugin.manifest.name}" does not declare an AW config schema.`),
            { code: 'configSchemaUnavailable' });
            const fields = plugin.manifest.config
              ? (await import('@lesliechan721/aw-plugin-core/manifest')).selectPluginConfigLayer(plugin.manifest.config, platform).fields
              : {};
            const store = await readPluginConfigStore({ sourceId: source.sourceId,
              sourceIdentity: source.sourceIdentity, logicalIdentity: source.logicalIdentity,
              pluginName: plugin.manifest.name, scope: 'user', platform, cwd: context.cwd, env: context.env,
              schema: fields });
            if (removeKeys.some(name => !Object.hasOwn(store.values, name))) {
              throw new WriteCommandRequestError(key ? `Unknown config key "${key}" in the selected layer.` : 'Unknown saved configuration field in unset.');
            }
            if (setKeys.some(name => !Object.hasOwn(fields, name))) {
              throw new WriteCommandRequestError(key ? `Unknown config key "${key}".` : 'Unknown configuration field in set.');
            }
            const requested = patch?.updates ?? {};
            if (command === 'set') {
              const field = fields[key!]!;
              let inputValue: unknown;
              const sensitive = field.sensitive === true;
              if (sensitive && (rawOptions.valueJson !== undefined || rawOptions.preset !== undefined)) {
                throw Object.assign(new WriteCommandRequestError('Sensitive config requires --value-stdin.'), { code: 'sensitiveConfigInputUnsupported' });
              }
              if (rawOptions.valueStdin) inputValue = await readUtf8Stdin(context.stdin);
              else if (rawOptions.valueJson !== undefined) {
                try { inputValue = JSON.parse(rawOptions.valueJson) as unknown; }
                catch { throw new WriteCommandRequestError('--value-json must contain valid JSON.'); }
              } else {
                if (field.type === 'set') {
                  throw new WriteCommandRequestError('Set fields do not support --preset; use --value-json with a JSON array.');
                }
                const preset = field.choices?.presets.find((candidate) => candidate.id === rawOptions.preset);
                if (!preset) throw new WriteCommandRequestError(`Unknown preset "${rawOptions.preset}".`);
                inputValue = structuredClone(preset.value);
              }
              requested[key!] = inputValue;
            }
            const updates = await coercePluginConfigUpdates({ schema: fields, updates: requested, cwd: context.cwd })
              .catch((error: unknown): never => {
                throw new WriteCommandRequestError(
                  (error instanceof PluginConfigValueValidationError ? error.publicMessage : undefined)
                    ?? (patch ? 'Invalid configuration patch value.' : `Invalid value for configuration field "${key}".`),
                );
              });
            const request = { updates, removeKeys };
            const mapCandidateError = (error: unknown): never => {
              if ((error as { code?: string })?.code === 'configReferenceInvalid') {
                throw new WriteCommandRequestError(patch ? 'Invalid configuration patch value or reference.' : `Invalid value or reference for configuration field "${key}".`);
              }
              throw error;
            };
            if (catalogOperationContext) {
              await assertPluginConfigMutationCandidate({ sourceId: source.sourceId, sourceIdentity: source.sourceIdentity,
                logicalIdentity: source.logicalIdentity, pluginName: plugin.manifest.name, manifest: plugin.manifest,
                scope: work.context, platform, cwd: context.cwd, env: context.env,
                catalogSource: source, operationContext: catalogOperationContext, catalogReadScope,
                ...request,
              }).catch(mapCandidateError);
            }
            const mutation = { kind: 'patch' as const, ...request };
            const apply = rawOptions.apply === true && !cleanupApplyError;
            const rebuildRuntime = { ...context, onInstallPlan: options.operationProgress?.onInstallPlan,
              onInstallTargetState: options.operationProgress?.onInstallTargetState, awHomeMutationToken, catalogSource: source, catalogReadScope, scriptTimeoutMs,
              ...(catalogOperationContext ? { catalogOperationContext, expectedGenerationSetDigest: catalogOperationContext.generationSetDigest } : {}) };
            const reviewed = apply ? await preparePublicConfigConfirmation({ plugin, scope: work.context,
              context: work.context, platform, cwd: context.cwd, env: context.env, cliVersion: resolveCliVersion(),
              nativeCliRunner: context.nativeCliRunner, awHomeMutationToken, yes: rawOptions.yes, dryRun: rawOptions.dryRun, mutation, rebuildRuntime })
              : undefined;
            const confirmation = reviewed?.confirmation ?? { required: false, provided: rawOptions.yes === true, effects: [] };
            const writeOptions = { plugin, pluginName: plugin.manifest.name, scope: work.context, context: work.context,
              platform, cliVersion: resolveCliVersion(), cwd: context.cwd, env: context.env, nativeCliRunner: context.nativeCliRunner,
              rebuildRuntime, request };
            if (!awHomeMutationToken) {
              if (cleanupApplyError) throw cleanupApplyError;
              await preparePluginConfigWrite(writeOptions, reviewed?.selection?.impact).catch(mapCandidateError);
              const { prepareProfileAutoSync } = await import('./utils/plugin-config-profiles.js');
              await prepareProfileAutoSync(
                {
                  cwd: context.cwd,
                  env: context.env,
                  signal: context.signal,
                  catalogReadScope,
                  operationContext: catalogOperationContext,
                  catalogSource: source,
                  plugin,
                },
                pluginId,
              );
              const errors = reviewed?.previewBlockers ?? [];
              return buildConfigMutationReceipt(receiptCommand, {
                pluginId, sourceId: source.sourceId, context: work, platform: platform ?? 'common', scope: 'user',
                dryRun: true, confirmation, configWrite: 'notStarted', ok: !errors.length, errors,
                overallState: errors.length ? 'failed' : 'succeeded',
                affectedFields: [...setKeys, ...removeKeys].map(key => ({ key, action: Object.hasOwn(updates, key) ? 'set' : 'unset' })),
              });
            }
            let writeReceipt: Awaited<ReturnType<typeof applyPluginConfigWrite>>;
            try {
              options.operationProgress?.beginConfigWrite(pluginId, reviewed);
              writeReceipt = await applyPluginConfigWrite({ ...writeOptions, awHomeMutationToken,
                reviewedSelection: reviewed?.selection, reviewedSelectionToken: awHomeMutationToken,
                reviewedConfirmation: reviewed?.confirmation, lockedCommands: reviewed?.lockedCommands,
                expectedEvidence: reviewed?.evidence,
                expectedCommandPackageEvidence: reviewed?.commandPackageEvidence,
                expectedHostPermissionEffects: reviewed?.hostPermissionEffects,
                preparedHandoff: reviewed?.handoff,
                apply, sharedNativeApplyConfirmed: rawOptions.yes === true }).catch(mapCandidateError);
              options.operationProgress?.emit({ stage: 'config-write', status: 'done', pluginId });
            } finally {
              if (reviewed?.lockedPreparation) await disposePluginConfigApply(reviewed.lockedPreparation.plan);
            }
            return buildConfigMutationReceipt(receiptCommand, {
              ...writeReceipt, confirmation, ok: writeReceipt.overallState === 'succeeded' && !cleanupApplyError, plugin: plugin.manifest.name,
              ...(cleanupApplyError ? {
                overallState: 'partial' as const,
                apply: configApplyLayerFailure(cleanupApplyError),
              } : {}),
              pluginName: plugin.manifest.name, pluginId, sourceId: source.sourceId, sourceIdentity: source.sourceIdentity,
              context: work, platform: platform ?? 'common',
              ...(command === 'unset' ? { removedKey: key, existed: true } : {}),
              affectedFields: [...setKeys, ...removeKeys].map(name => ({
                key: name, title: fields[name]?.title ?? name, kind: 'manifest' as const, reserved: false,
                action: Object.hasOwn(updates, name) ? 'set' as const : 'unset' as const, scope: 'user' as const,
                ...(writeReceipt.staleRemovedKeys?.includes(name) ? { stale: true as const } : {}),
              })),
            });
          }, { dryRun: rawOptions.dryRun, validationMode: rawOptions.apply ? 'transport' : 'manifest-only' }));
        if (!receipt) return;
        if (cleanupApplyError) {
          const result = projectReceipt(`plugin.config.${command}`, receipt);
          writeJsonReceipt(io.stdout, configLayerRecoveryResult(result, cleanupApplyError, receipt.pluginId));
        } else {
          writeJsonReceipt(io.stdout, receipt);
        }
        commandExitState.exitCode = receipt.overallState === 'succeeded' ? 0 : rawOptions.dryRun ? 3 : 1;
      } catch (error) {
        await writeConfigMutationFailure(receiptCommand, resolvedPluginId ?? selector, error, rawOptions.dryRun);
      }
    });
  }

  config.command('purge').argument('<plugin>')
    .addOption(new Option('--dry-run', 'Inspect the configuration without deleting it').conflicts('yes'))
    .option('-y, --yes', 'Delete the complete local configuration document')
    .action(async (pluginId: string, raw: { yes?: boolean; dryRun?: boolean }) => {
      const { parsePluginId } = await import('./utils/multi-source-catalog.js');
      const { sourceId, pluginName } = normalizeWriteRequest(() => parsePluginId(pluginId));
      if (!sourceId) throw new WriteCommandRequestError('Specify a source-qualified plugin ID.');
      const confirmation: Confirmation = { required: true, provided: raw.yes === true, effects: [{
        code: 'configPurge', impact: 'user-wide', subject: { pluginId },
        message: 'Delete all local configuration layers and credentials for this plugin across projects.',
      }] };
      const data = { pluginId, sourceId, pluginName, confirmation, dryRun: raw.dryRun === true };
      if (!raw.yes && !raw.dryRun) {
        io.result?.(commandResult('plugin.config.purge', data, { status: 'blocked', diagnostics: [{
          severity: 'error', code: 'confirmationRequired', message: 'Review the deletion and repeat with --yes.',
        }] }));
        return;
      }
      const { purgePluginConfig } = await import('./utils/plugin-config-write.js');
      try {
        if (!raw.dryRun) options.operationProgress?.emit({ stage: 'cleanup', status: 'running', pluginId });
        const { warning, ...outcome } = await purgePluginConfig({ ...data, cwd, env, signal: options.signal });
        io.result?.(commandResult('plugin.config.purge', { ...data, ...outcome }, {
          diagnostics: warning ? [{ ...warning, severity: 'warning' }] : [],
        }));
      } catch {
        io.result?.(commandResult('plugin.config.purge', { ...data, confirmation: null }, { status: 'blocked', diagnostics: [{
          severity: 'error', code: 'configPurgeBlocked',
          message: 'Check the AW_HOME lock, permissions and configuration path for links or special files, then retry.',
        }] }));
      }
    });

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
        disposePluginConfigApply,
        resetPluginConfigWithHelper,
      } = await import('./utils/plugin-config-write.js');
      const { CatalogLeaseEscapeError, withResolvedCatalogPlugin, withResolvedConfigPlugin } = await import('./utils/multi-source-catalog.js');
      const { CatalogPreparationReadScope } = await import('./utils/catalog-operation-context.js');
      const { withAwHomeMutationLock } = await import('./utils/aw-home-mutation-lock.js');
      const context = await createActionContext('config:reset', rawOptions);
      let resolvedPluginId: string | undefined;
      try {
        let cleanupApplyError: ConfigLayerError | undefined;
        const work = await configContext(context, rawOptions);
        const platform = configPlatform(rawOptions);
        const scriptTimeoutMs = normalizeWriteRequest(() => resolveScriptTimeoutMs(rawOptions));
        const resetReceipt = await runActionWithContext(context, () => withAwHomeMutationLock({
          env: context.env, signal: context.signal, onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status),
          action: async (awHomeMutationToken) => {
            const { env, signal } = context;
            const catalogReadScope = new CatalogPreparationReadScope({ env, signal, mutationToken: awHomeMutationToken });
            const located = await resolveStoredConfigResetIdentity({ selector, context, scope: 'user' });
            resolvedPluginId = located.pluginId;
            const confirmDeletion = (): Confirmation => {
              const confirmation = deriveConfirmation({ kind: 'config-reset', pluginId: located.pluginId,
                target: platform, provided: rawOptions.yes });
              if (!confirmation.provided) throw Object.assign(new Error('Repeat the command with --yes to confirm the listed effects.'), {
                code: 'confirmationRequired', confirmation, onlyConfirmationRequired: !rawOptions.apply,
              });
              return confirmation;
            };
            const deletionReview = rawOptions.apply ? undefined : confirmDeletion();
            const resetStore = async (resolution: Pick<ResolvedConfigPlugin, 'plugin' | 'source'> | null, pluginError: Error | null,
              catalogOperationContext?: CatalogOperationContext) => {
              const plugin = resolution?.plugin ?? null;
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
              const rebuildRuntime = { ...context, onInstallPlan: options.operationProgress?.onInstallPlan,
                onInstallTargetState: options.operationProgress?.onInstallTargetState, awHomeMutationToken, catalogReadScope, scriptTimeoutMs,
                ...(resolution ? { catalogSource: resolution.source } : {}),
                ...(catalogOperationContext ? { catalogOperationContext, expectedGenerationSetDigest: catalogOperationContext.generationSetDigest } : {}) };
              const reviewed = plugin && apply ? await preparePublicConfigConfirmation({ plugin,
                scope: work.context, context: work.context, platform, cwd: context.cwd, env: context.env,
                cliVersion: resolveCliVersion(), nativeCliRunner: context.nativeCliRunner, awHomeMutationToken,
                yes: rawOptions.yes, mutation: { kind: 'reset' }, rebuildRuntime }) : undefined;
              let confirmation: Confirmation;
              let receipt: Awaited<ReturnType<typeof resetPluginConfigWithHelper>>;
              try {
                confirmation = reviewed?.confirmation ?? deletionReview ?? confirmDeletion();
                options.operationProgress?.beginConfigWrite(located.pluginId, reviewed);
                receipt = await resetPluginConfigWithHelper({ ...located, plugin, pluginError, platform, scope: work.context,
                  context: work.context, cliVersion: resolveCliVersion(), cwd: context.cwd, env: context.env, awHomeMutationToken,
                  nativeCliRunner: context.nativeCliRunner, apply,
                  reviewedSelection: reviewed?.selection, reviewedSelectionToken: awHomeMutationToken,
                  reviewedConfirmation: reviewed?.confirmation, lockedCommands: reviewed?.lockedCommands,
                  expectedEvidence: reviewed?.evidence,
                  expectedCommandPackageEvidence: reviewed?.commandPackageEvidence, expectedHostPermissionEffects: reviewed?.hostPermissionEffects,
                  preparedHandoff: reviewed?.handoff, rebuildRuntime,
                  sharedNativeApplyConfirmed: reviewed?.confirmation.provided });
                options.operationProgress?.emit({ stage: 'config-write', status: 'done', pluginId: located.pluginId });
              } finally {
                if (reviewed?.lockedPreparation) await disposePluginConfigApply(reviewed.lockedPreparation.plan);
              }
              return { ...receipt, ...located, confirmation,
                ...(cleanupApplyError ? {
                  overallState: 'partial' as const,
                  apply: configApplyLayerFailure(cleanupApplyError),
                } : {}),
              };
            };
            let started = false;
            try {
              const resolutionOptions = { selector: located.pluginId, cliVersion: resolveCliVersion(), env, signal, catalogReadScope };
              if (!rawOptions.apply) {
                return await withResolvedConfigPlugin({ ...resolutionOptions, consume: (resolution) => {
                  started = true;
                  return resetStore(resolution, null);
                } });
              }
              const operationContext = await catalogReadScope.resolve({ sourceIds: [located.sourceId] }, true);
              return await withResolvedCatalogPlugin({ ...resolutionOptions, operationContext, consume: (resolution) => {
                started = true;
                return resetStore(resolution, null, operationContext);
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
        } else {
          writeJsonReceipt(io.stdout, receipt);
        }
        commandExitState.exitCode = receipt.overallState === 'succeeded' ? 0 : 1;
      } catch (error) { await writeConfigMutationFailure('config:reset', resolvedPluginId ?? selector, error); }
    });

  contextualCommand(config.command('apply').argument('<plugin>'))
    .addOption(strictValueOption('--platform <target>', 'apply the selected configuration layer', PLATFORM_TARGETS))
    .option('--target <target>', 'limit existing-output refresh to this platform target', collectUniqueOption)
    .option('-y, --yes', 'confirm reviewed output changes', false)
    .option('--script-timeout <ms>', PLUGIN_SCRIPT_TIMEOUT_HELP)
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
      const context = await createActionContext('config:apply', rawOptions);
      const work = await configContext(context, rawOptions, true);
      const platform = configPlatform(rawOptions);
      const targets = rawOptions.target?.map((target) => normalizeWriteRequest(() => parsePlatformTargetValue(target)));
      const scriptTimeoutMs = normalizeWriteRequest(() => resolveScriptTimeoutMs(rawOptions));
      let resolved: { plugin: string; pluginId: string; sourceId: string } | undefined;
      let confirmed: Confirmation | undefined;
      const receipt = await runActionWithContext(context, () => withResolvedConfigMutationPlugin(context, selector,
        async ({ plugin, pluginId, source, catalogReadScope }, awHomeMutationToken, catalogOperationContext) => {
          const identity = { plugin: plugin.manifest.name, pluginId, sourceId: source.sourceId };
          resolved = identity;
          const preferences = await observePreferences({ scope: 'user', cwd: context.cwd, env: context.env });
          resolveActiveConfigPlatforms(pluginId, plugin.manifest, preferences);
          for (const selected of [...(platform ? [platform] : []), ...(targets ?? [])]) {
            assertConfigLayerWritable(pluginId, plugin.manifest, preferences, selected);
          }
          const rebuildRuntime = { ...context, onInstallPlan: options.operationProgress?.onInstallPlan,
            onInstallTargetState: options.operationProgress?.onInstallTargetState, catalogOperationContext, catalogSource: source, catalogReadScope,
            expectedGenerationSetDigest: catalogOperationContext?.generationSetDigest, scriptTimeoutMs };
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
            rebuildRuntime,
          }, reviewed.lockedPreparation).catch((error: unknown) => {
            if (!(error instanceof ConfigApplyInterruptedError)) throw error;
            return { configWrite: error.configWrite, overallState: 'partial' as const,
              apply: error.apply, errors: [{ code: error.code, message: error.operationDiagnostic.safeMessage }] };
          });
          return { ...applied, ...identity, confirmation: reviewed.confirmation, context: work, platform: platform ?? 'common' };
        }, { validationMode: 'transport', retainCompletedResultOnAbort: true })).catch(async (error: unknown) => {
          if (error instanceof ConfigLayerError) {
            await writeConfigMutationFailure('config:apply', resolved?.pluginId ?? selector, error);
            return undefined;
          }
          if (error instanceof CatalogLeaseEscapeError) throw error;
          if (error && typeof error === 'object' && 'confirmation' in error) {
            await writeConfigMutationFailure('config:apply', resolved?.pluginId ?? selector, error);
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
      writeJsonReceipt(io.stdout, result);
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

function configurePublicCommands(program: Command, options: ProgramOptions, io: CliIo, exit: { exitCode: number }, writeLegacyDiagnostic: CliIo['stderr']): void {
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
  const context = async (name: string, raw: RawDiagnosticsOptions = {}): Promise<CliExecutionContext> => {
    const { createCliExecutionContext } = await import('./commands/runtime.js');
    return createCliExecutionContext({ ...options, io, interactive: false, reporter: options.reporter ?? createNoopReporter(), diagnostics: toCliDiagnosticsOptions(name, raw, options.diagnostics) });
  };
  const proxy = program.command('proxy');
  for (const verb of ['show', 'set', 'unset'] as const) {
    const cmd = proxy.command(verb);
    if (verb !== 'show') cmd.addOption(strictValueOption('--agent <target>', 'Configure one agent', PLATFORM_TARGETS.filter((id) => id !== 'generic')));
    if (verb === 'unset') cmd.option('--all', 'Reset the global policy and every agent override');
    if (verb === 'set') {
      const bypass = new Option('--no-proxy <list>', 'Comma-separated hosts that bypass the proxy');
      bypass.negate = false; // This takes a value, unlike Commander's --no-* boolean switches.
      cmd.addOption(strictValueOption('--mode <mode>', 'Choose the proxy policy', ['inherit', 'inherit-global', 'direct', 'custom']))
        .option('--url <url>', 'Default HTTP, HTTPS and ALL proxy address')
        .option('--url-stdin', 'Read a URL or JSON endpoint object from stdin')
        .option('--http-proxy <url>', 'Override HTTP_PROXY')
        .option('--https-proxy <url>', 'Override HTTPS_PROXY')
        .option('--all-proxy <url>', 'Override ALL_PROXY')
        .addOption(bypass);
    }
    cmd.action(async (raw) => {
      const { proxyCommand } = await import('./commands/proxy-command.js');
      io.result?.(await proxyCommand(verb, raw, options.env ?? process.env, options.stdin ?? process.stdin));
    });
  }

  const sourceStatus = find(source, 'status');
  sourceStatus.option('--remote', 'Check remote candidates without changing stored state');
  sourceStatus.action(async (id: string | undefined, raw: RawDiagnosticsOptions & { remote?: boolean }) => {
    const { projectReceipt } = await import('./output/receipt-projection.js');
    const { listCatalogSources } = await import('./commands/catalog-source.js');
    const { catalogSourceStatusCommand, catalogSourceRemoteStatusCommand } = await import('./commands/catalog-generation.js');
    const env = options.env ?? process.env;
    const action = await context('source.status', raw);
    await runActionWithContext(action, async () => {
      const [observed, configured] = await Promise.all([
        raw.remote ? catalogSourceRemoteStatusCommand({
          sourceId: id, cliVersion: resolveCliVersion(), cwd: options.cwd, env,
          signal: action.signal, runtime: { debugLogger: action.debugLogger },
          onCheckProgress: ({ sourceId, status, durationMs }) => reportCliPhase(action.reporter, 'check-remote-source', status, { subject: sourceId, durationMs }),
        }) : catalogSourceStatusCommand({ sourceId: id, env, debugLogger: action.debugLogger }).then((status) => ({ ...status, remote: undefined })),
        listCatalogSources({ env }),
      ]);
      const result = { ...observed, primarySourceId: configured.primarySourceId, sources: observed.sources.map((source) => ({ ...source, configuration: configured.sources.find((entry) => entry.id === source.sourceId) ?? null })) } satisfies SourceStatusData;
      const remote = observed.remote;
      if (!remote) { io.result?.(result); return; }
      io.result?.(projectReceipt('source.status', { ...result, complete: remote.every((entry) => entry.checked) }));
    });
  });

  for (const name of ['install', 'remove', 'sync'] as const) {
    const cmd = plugin.command(name).argument(name === 'install' ? '<plugins...>' : '[plugins...]');
    // Keep collection and validation at their existing boundaries.
    const target = new Option('--target <target>', 'Select an execution target').argParser(collectUniqueOption);
    target.argChoices = [...PLATFORM_TARGETS];
    if (name !== 'sync') cmd.addOption(strictValueOption('--scope <scope>', 'Requirement or physical scope', ['user', 'project']).makeOptionMandatory());
    cmd.addOption(strictValueOption('--context <context>', 'User or current project context', ['user', 'project']))
      .addOption(target)
      .option('-y, --yes', 'Confirm the listed effects');
    if (name !== 'sync') cmd.addOption(strictValueOption('--only <mode>', 'Limit the effects', name === 'install' ? ['requirements'] : ['requirements', 'outputs']));
    if (name === 'remove') cmd
      .option('--delete-config', 'Delete all local plugin configuration')
      .option('--keep-dependencies', 'Keep orphan dependency output during normal removal')
      .option('--force', 'Bypass the dependency guard; with --only outputs, recover provably owned damaged output');
    cmd.addOption(new Option('--dry-run', 'Plan the operation without saving requirements, activating sources or deploying outputs').conflicts('yes'))
      .option('--script-timeout <ms>', PLUGIN_SCRIPT_TIMEOUT_HELP);
    if (name === 'sync') cmd.option('--rebuild', 'Rebuild selected owned output').option('--refresh', 'Refresh required Catalog sources');
    cmd.action(async (plugins: string[], raw: Record<string, unknown>) => {
      const { runPublicLifecycle } = await import('./commands/public-lifecycle.js');
      const action = await context(`plugin.${name}`, raw);
      io.result?.(await runActionWithContext(action, () => runPublicLifecycle(name, plugins, { ...raw, onInstallPlan: options.operationProgress?.onInstallPlan,
        explicitJson: options.explicitJson, cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });
  }
  plugin.command('list')
    .addOption(localeOption())
    .option('--requested', 'List direct requirement roots')
    .addOption(strictValueOption('--scope <scope>', 'Requirement scope', ['user', 'project']))
    .action(async (raw: Record<string, unknown>) => {
      const { runPublicPluginList } = await import('./commands/public-plugin-query.js');
      const action = await context('plugin.list', raw);
      io.result?.(await runActionWithContext(action, () => runPublicPluginList({ ...raw, cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });
  dev.command('guide').argument('[topic]')
    .option('--list', 'List available guide topics')
    .option('--with-capabilities', 'Include the topic’s authoring capabilities')
    .action(async (topic: string | undefined, raw: { list?: boolean; withCapabilities?: boolean }) => {
      const { runDevGuide } = await import('./commands/dev-guide.js');
      const result = await runDevGuide({ topic, ...raw, awVersion: resolveCliVersion() });
      writeJsonReceipt(io.stdout, result);
      exit.exitCode = publicExitCode(result, result.diagnostics.some(({ code }) => code === 'unknownGuideTopic' || code === 'invalidArguments'));
    });
  plugin.command('guide').argument('<plugin>')
    .action(async (selector: string) => {
      const { runPluginGuide } = await import('./commands/plugin-guide.js');
      const result = await runPluginGuide(selector, options.env);
      writeJsonReceipt(io.stdout, result);
      exit.exitCode = publicExitCode(result, result.status === 'failed');
    });
  plugin.command('show').argument('<plugin>')
    .addOption(localeOption())
    .action(async (selector: string, raw: RawDiagnosticsOptions & { locale?: string }) => {
      const { runPublicPluginShow } = await import('./commands/public-plugin-query.js');
      const action = await context('plugin.show', raw);
      io.result?.(await runActionWithContext(action, () => runPublicPluginShow(selector, { locale: raw.locale, cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });
  plugin.command('status').argument('[plugins...]')
    .addOption(strictValueOption('--context <context>', 'Observation context', ['user', 'project']))
    .option('--observe-native', 'Start OpenCode when selected to observe plugin loading')
    .action(async (plugins: string[], raw: Record<string, unknown>) => {
      const { runPublicPluginStatus } = await import('./commands/public-plugin-query.js');
      const action = await context('plugin.status', raw);
      io.result?.(await runActionWithContext(action, () => runPublicPluginStatus(plugins, { ...raw, cwd: options.cwd ?? process.cwd(), env: options.env, cliVersion: resolveCliVersion() }, action)));
    });

  devPlugin.command('remove').argument('<plugin>')
    .option('--workspace-root <path>', 'Catalog Workspace root').option('-y, --yes', 'Confirm source deletion');
  devPlugin.command('status').argument('[plugin]')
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
      attach(cmd);
    }
  };
  attach(program);
  attachGlobalOptions(program);
  program.hook('preAction', (_root, action) => { action.setOptionValue('json', true); });
}

function attachGlobalOptions(command: Command): void {
  const id = commandId(command);
  if (isPublicResultCommandId(id) && PROGRESS_COMMANDS[id] && id !== 'command.package.sync') {
    command.option('--progress-jsonl', 'Stream JSON progress on stderr and return a single JSON result');
  }
  const metadata = COMMAND_HELP[id || 'aw'];
  if (metadata) {
    command.description(metadata.description);
    for (const argument of command.registeredArguments) {
      argument.description = metadata.arguments?.[argument.name()]?.description ?? '';
    }
  }
  for (const { flags, description } of GLOBAL_OPTION_SPECS) {
    if ((id === 'command.run' || id === 'internal' || id.startsWith('internal.'))
      && (flags === '--no-color' || flags === '--no-progress')) continue;
    command.option(flags, description);
  }
  for (const child of command.commands) attachGlobalOptions(child);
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

function argumentUsage(argument: Argument): string {
  const label = argument.name() + (argument.variadic ? '...' : '');
  return argument.required ? '<' + label + '>' : '[' + label + ']';
}

function buildHelpData(program: Command, selected: Command): HelpData {
  const id = commandId(selected) || 'aw';
  const metadata = COMMAND_HELP[id];
  const passthrough = id === 'command.run';
  const help = selected.createHelp();
  const commands = help.visibleCommands(selected).filter((child) => selected.commands.includes(child));
  const usage = [
    'aw', ...(selected === program ? [] : id.split('.')),
    ...(commands.length ? ['<command>'] : selected.registeredArguments.map(argumentUsage)), '[options]',
  ].join(' ');
  const ownOptions = help.visibleOptions(selected).sort((a, b) =>
    Number(b.long === '--help') - Number(a.long === '--help'));
  const optionFlags = new Set<string>();
  const options: HelpData['options'] = [];
  // Global options are already registered on their consuming command. Reading
  // only this owner's options keeps the root's -V separate from child --version.
  for (const option of ownOptions) {
    const flag = option.long ?? option.short ?? option.flags;
    if (optionFlags.has(flag)) continue;
    const global = flag === '--help' || GLOBAL_OPTION_SPECS.some(({ flags }) => flags === option.flags);
    if (passthrough && global && flag !== '--help' && flag !== '--json') continue;
    optionFlags.add(flag);
    const supplement = metadata?.options?.[flag];
    const defaultValue: unknown = supplement?.displayDefault ?? option.defaultValue;
    options.push({
      flags: option.flags,
      description: passthrough && flag === '--json' ? 'Output structured help (use with --help)'
        : supplement?.description ?? option.description,
      scope: global ? 'global' : 'command',
      required: supplement?.required ?? option.mandatory,
      repeatable: supplement?.repeatable ?? option.variadic,
      choices: option.argChoices ?? null,
      ...(typeof defaultValue === 'number' || typeof defaultValue === 'string' || defaultValue === true ? { defaultValue } : {}),
      conflicts: [...supplement?.conflicts ?? []],
    });
  }
  return {
    command: id,
    usage: metadata?.usage ?? usage,
    description: selected.description(),
    arguments: selected.registeredArguments.map((argument) => {
      const spec = metadata?.arguments?.[argument.name()];
      return {
        name: argument.name(), required: argument.required, variadic: argument.variadic,
        description: argument.description,
        ...(spec?.format ? { format: spec.format } : {}),
        choices: spec?.choices ? [...spec.choices] : argument.argChoices ?? null,
      };
    }),
    options,
    commands: commands.map((child) => ({
      command: commandId(child),
      name: [child.name(), ...child.registeredArguments.map(argumentUsage)].join(' '),
      description: child.description(),
      ...(id === 'dev.eval' && isEvalForwardCommand(child.name()) ? { passthroughExitCode: true } : {}),
    })),
    resultSchema: {
      schemaVersion: CLI_OUTPUT_SCHEMA_VERSION, statuses: ['success', 'partial', 'blocked', 'failed'],
      exitCodes: AW_EXIT_CODES, signalExitCodes: AW_SIGNAL_EXIT_CODES,
      ...(passthrough ? { passthroughExitCode: true } : {}),
    },
    rules: [...metadata?.rules ?? []],
    effects: [...metadata?.effects ?? []],
    examples: metadata?.examples?.map((example) => [...example]) ?? [],
  };
}

function scanPresentation(program: Command, argv: readonly string[]) {
  const result = { json: false, progressJsonl: false, help: false, version: false, verbose: false, noColor: false, noProgress: false,
    hasUnknownOption: false, invalidShortCluster: false };
  let command = program;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === '--') break;
    if (!token.startsWith('-')) { command = command.commands.find((entry) => entry.name() === token) ?? command; continue; }
    const available = [...command.options, ...program.options];
    if (token.startsWith('--')) {
      const flag = token.split('=')[0]!;
      const option = available.find((entry) => entry.long === flag);
      if (flag === '--progress-jsonl' && option) result.progressJsonl = true;
      if (flag === '--json') result.json = true;
      if (flag === '--verbose') result.verbose = true;
      if (flag === '--no-color') result.noColor = true;
      if (flag === '--no-progress') result.noProgress = true;
      if (token === '--help') result.help = true;
      if (!option ? token !== '--help' : token !== flag && !option.required && !option.optional) {
        result.hasUnknownOption = true;
      }
      if (token === '--version' && !option?.required) result.version = true;
      if (option?.required && token === flag) {
        index++;
        result.hasUnknownOption ||= index === argv.length;
      }
    } else {
      let known = token !== '-';
      let help = false;
      let version = false;
      for (let offset = 1; offset < token.length; offset++) {
        const flag = `-${token[offset]}`;
        const option = available.find((entry) => entry.short === flag);
        if (!option && flag !== '-h') known = false;
        if (flag === '-j') result.json = true;
        if (flag === '-v') result.verbose = true;
        if (flag === '-h') help = true;
        if (flag === '-V') version = true;
        if (option?.required) { if (offset === token.length - 1) index++; break; }
      }
      if (known) {
        result.help ||= help;
        result.version ||= version;
      } else {
        result.hasUnknownOption = true;
        result.invalidShortCluster ||= help || version;
      }
    }
  }
  return result;
}

function isEvalForwardCommand(name: string): boolean {
  return Object.hasOwn(EVAL_FORWARD_COMMANDS, name);
}

export async function runCli(argv: string[], options: CliRuntimeOptions = {}): Promise<number> {
  // The engine owns the entire tail, including help, version and the delimiter.
  const [group, command, leaf] = argv;
  if (group === 'dev' && command === 'eval' && leaf) {
    const versionIndex = leaf === '--json' || leaf === '-j' ? 3 : 2;
    const version = argv[versionIndex] === '--version' || argv[versionIndex] === '-V';
    if (version || isEvalForwardCommand(leaf)) {
      const { forwardEval } = await import('./commands/eval-forward.js');
      const args = version && leaf !== '--version'
        ? ['--version', ...(versionIndex === 3 ? ['--json'] : []), ...argv.slice(versionIndex + 1)]
        : argv.slice(2);
      return forwardEval(args, options);
    }
  }
  const interruption = createPublicCommandInterruption();
  const io = { ...createDefaultIo(), ...options.io };
  const delimiter = argv.indexOf('--');
  const awArgs = delimiter < 0 ? argv : argv.slice(0, delimiter);
  let cachedUiContext: CliExecutionContext | undefined;
  const getUiContext = async (): Promise<CliExecutionContext> => {
    if (!cachedUiContext) {
      const { createCliExecutionContext } = await import('./commands/runtime.js');
      cachedUiContext = createCliExecutionContext({ ...options, io });
    }
    return cachedUiContext;
  };
  let receipt: unknown;
  const stderr: Array<{ kind: 'log' | 'legacy-diagnostic'; text: string }> = [];
  const bufferLog = (text: string): void => { stderr.push({ kind: 'log', text }); };
  let progressController: CliProgressController | undefined;
  const forwardReporter = (send: () => void | Promise<void>): void | Promise<void> => {
    try {
      const out = send();
      if (out) return Promise.resolve(out).catch(() => undefined);
    } catch { /* downstream diagnostics are observational too */ }
  };
  const progressReporter: CommandReporter = {
    event(event) {
      commandOptions.operationProgress?.event(event);
      if (progressController) return progressController.reporter.event(event);
      if (options.reporter) return forwardReporter(() => options.reporter!.event(event));
    },
    notice(notice) {
      if (progressController) return progressController.reporter.notice(notice);
      if (options.reporter) return forwardReporter(() => options.reporter!.notice(notice));
    },
  };
  const finishProgress = (): void => { progressController?.finish(); };
  const commandOptions: ProgramOptions = { ...options, interactive: false, reporter: progressReporter, io: {
    stdout: bufferLog, stderr: bufferLog, result: (value) => { receipt = value; },
  } };
  const program = buildProgram(commandOptions, (text) => { stderr.push({ kind: 'legacy-diagnostic', text }); });
  const presentation = scanPresentation(program, awArgs);
  const json = presentation.json || presentation.progressJsonl;
  commandOptions.explicitJson = json;
  commandOptions.getUiContext = getUiContext;
  const verbose = presentation.verbose || options.diagnostics?.verbose === true;
  const capabilities = resolveTerminalCapabilities({ options, env: options.env ?? process.env, noColor: presentation.noColor, json });
  const resolvedCommand = resolveRegisteredCommand(program, awArgs);
  const selected = resolvedCommand.command;
  const id = selected && selected !== program ? commandId(selected) : null;
  const env = options.env ?? process.env;
  const input = options.stdin ?? process.stdin;
  const terminal = !json && !env.CI && capabilities.stdoutIsTty && capabilities.stderrIsTty
    && 'isTTY' in input && input.isTTY === true;
  if (id === 'self.update.apply') commandOptions.interactive = terminal && options.interactive !== false;
  const retryInvocation = (command: Command) => ({
    positionals: command.args, options: command.opts(), explicitJson: presentation.json,
  });
  const configInterrupt = id === 'target.recover-config' || id === 'plugin.config.apply' || id === 'plugin.config.suggestions'
    || id === 'config.profile.prune' || id === 'config.profile.apply' || id === 'config.profile.update' || id === 'config.profile.edit';
  const controlledInterrupt = configInterrupt || ['plugin.install', 'plugin.remove', 'plugin.sync',
    'dev.plugin.create', 'dev.plugin.validate', 'dev.plugin.remove', 'dev.plugin.status',
    'dev.skill.create', 'dev.skill.validate'].includes(id ?? '');
  if (controlledInterrupt) {
    commandOptions.interruption = interruption;
    commandOptions.signal = configInterrupt && options.signal
      ? AbortSignal.any([options.signal, interruption.signal]) : interruption.signal;
  }
  if (id === 'command.run' && (presentation.noColor || presentation.noProgress)) {
    // This path owns child stdio and does not use the public result protocol.
    io.stderr(`aw: invalidArguments: Unknown option ${presentation.noColor ? '--no-color' : '--no-progress'}.\n`);
    return 2;
  }
  if (id === 'command.run' && !presentation.help) {
    const prefix = argv.slice(0, resolvedCommand.index).filter((arg) => arg !== 'command');
    const [{ runManagedCommandCli }, context] = await Promise.all([
      import('./commands/managed-commands.js'),
      getUiContext(),
    ]);
    return runManagedCommandCli(['run', ...prefix, ...argv.slice(resolvedCommand.index + 1)],
      { ...context, interactive: false }, { cliEntry: fileURLToPath(import.meta.url), cliVersion: program.version()! });
  }
  let confirmation: Confirmation | null = null;
  // Keep the actual renderer reference. Even a cached import can re-resolve a replaced dist path.
  let views: typeof import('./output/render/views/index.js') | undefined;
  const emit = async (result: CommandResult<object>, invalid = false): Promise<number> => {
    finishProgress();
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
    const progress = commandOptions.operationProgress;
    if (progress) {
      progress.finish(result.status);
      result.data = { ...result.data, operationId: progress.operationId };
    }
    const wireResult = result.command === 'dev.eval.materialize' && result.status !== 'success'
      ? { ...result, data: null } : result;
    const output = json
      ? `${JSON.stringify(wireResult)}\n`
      : (views ?? await import('./output/render/views/index.js')).renderPublicResult(result, {
        verbose, color: capabilities.colorStdout, tty: capabilities.stdoutIsTty, width: capabilities.stdoutColumns,
      });
    io.stdout(output);
    if (json && !presentation.progressJsonl) for (const diagnostic of result.diagnostics) io.stderr(`${diagnostic.code}: ${diagnostic.message}\n`);
    if (!presentation.progressJsonl && (json ? options.diagnostics?.verbose || awArgs.includes('--verbose') : verbose)) {
      for (const { kind, text } of stderr) {
        if (json || (kind === 'log' && text.trim())) io.stderr(`${safePublicMessage(text.trim())}\n`);
      }
    }
    return interruption.cleanupFailed ? 1 : interruption.exitCode ?? publicExitCode(result, invalid);
  };
  // The registered passthrough leaves describe group help only. Any leaf
  // reaching AW parsing had options before the engine's argument boundary.
  if ((selected?.parent && commandId(selected.parent) === 'dev.eval' && isEvalForwardCommand(selected.name()))
    || (id === 'dev.eval' && (presentation.version || delimiter >= 0))) {
    const failure = commandResult(null, {}, { status: 'failed', diagnostics: [{
      code: 'invalidArguments', severity: 'error',
      message: 'Use aw dev eval <command> [options] or aw dev eval --version [--json].',
    }] });
    failure.command = id;
    return emit(failure, true);
  }
  if (selected && presentation.version) return emit(commandResult('version', { version: program.version()!, resultSchemaVersion: CLI_OUTPUT_SCHEMA_VERSION }));
  const emitHelp = async (target: Command): Promise<number> => {
    const data = buildHelpData(program, target);
    if (json) return emit(commandResult('help', data));
    io.stdout(renderHelpText(data, { color: capabilities.colorStdout }));
    return 0;
  };
  if (selected && presentation.help) return emitHelp(selected);
  if (argv.length === 0
    || selected === program && json && !presentation.hasUnknownOption && (delimiter < 0 || delimiter === argv.length - 1)) {
    return emitHelp(program);
  }
  // Only these adapters carry cancellation through every long-running child.
  // Other routes retain Node's normal signal termination until their domain
  // runner provides the same cleanup contract. Managed run exited above.
  const stopListening = controlledInterrupt ? interruption.listen() : () => undefined;
  const progressMode = resolveCliProgressMode({
    json, verbose, noProgress: presentation.noProgress || presentation.progressJsonl, capabilities,
    bypass: presentation.help || presentation.version || !isPublicResultCommandId(id),
  });
  const unregisterProgressCleanup = progressMode.kind === 'tty'
    ? registerBeforeSignalExit(() => finishProgress()) : () => undefined;
  if (progressMode.kind !== 'silent') {
    const { createCliProgressController } = await import('./output/cli-progress.js');
    progressController = createCliProgressController(io.stderr, options.reporter);
    progressController.activate(progressMode);
  }
  let authorPhase: { phase: CliPhase; subject?: string; started: number } | undefined;
  let authoringNeedsConfirmation = false;
  const authorPhases: Partial<Record<PublicResultCommandId, CliPhase>> = {
    'dev.plugin.build': 'build-plugin', 'dev.plugin.test': 'test-plugin',
    'dev.catalog.build': 'build-catalog', 'dev.catalog.publish.plan': 'publish-plan',
    'dev.catalog.publish.apply': 'publish-apply', 'dev.review.prepare': 'prepare-review',
    'dev.eval.materialize': 'prepare-eval',
  };
  const completeAuthorPhase = (failed: boolean): void => {
    if (!authorPhase) return;
    reportCliPhase(progressReporter, authorPhase.phase, failed ? 'fail' : 'done', {
      subject: authorPhase.subject, durationMs: performance.now() - authorPhase.started,
    });
    authorPhase = undefined;
  };
  try {
    program.hook('preAction', async (_root, command) => {
      interruption.signal.throwIfAborted();
      const raw = command.opts();
      const current = commandId(command);
      if (current === 'self.update.apply' && !json) views = await import('./output/render/views/index.js');
      if (current === 'dev.plugin.capabilities' && raw.surface !== undefined) {
        const { parsePluginCapabilitySurface } = await import('./commands/plugin-capabilities.js');
        normalizeWriteRequest(() => parsePluginCapabilitySurface(raw.surface));
      }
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
        if (!raw.yes) {
          authoringNeedsConfirmation = true;
          throw Object.assign(new Error('Repeat the command with --yes to confirm the listed effects.'), { code: 'confirmationRequired' });
        }
      }
      const kind = isPublicResultCommandId(current) ? PROGRESS_COMMANDS[current] : undefined;
      if (kind && presentation.progressJsonl && !presentation.noProgress) {
        const { streamOperationProgress } = await import('./output/progress-jsonl.js');
        commandOptions.operationProgress = streamOperationProgress(kind, io.stderr,
          current === 'plugin.remove' || current === 'target.exclude');
      }
      const phase = isPublicResultCommandId(current) ? authorPhases[current] : undefined;
      if (phase) {
        const name = command.args[0];
        const subject = (phase === 'build-plugin' || phase === 'test-plugin') && typeof name === 'string'
          && /^[a-z0-9][a-z0-9-]*$/u.test(name) ? name : undefined;
        authorPhase = { phase, subject, started: performance.now() };
        reportCliPhase(progressReporter, phase, 'start', { subject });
      }
    });
    await program.parseAsync(['node', 'aw', ...argv]);
    const exitCode = (program as Command & { __awCommandExitState: { exitCode: number } }).__awCommandExitState.exitCode;
    if (id === 'ui') return exitCode;
    if (receipt === undefined) {
      if (selected?.commands.length) return emitHelp(selected);
      throw new Error('The command did not return a result.');
    }
    const actionReceipt = receipt && typeof receipt === 'object' ? receipt as { ok?: boolean; valid?: boolean } : {};
    completeAuthorPhase(exitCode !== 0 || actionReceipt.ok === false || actionReceipt.valid === false);
    finishProgress();
    if (id === 'dev.plugin.test' && receipt && typeof receipt === 'object') {
      const logs = receipt as { stdout?: unknown; stderr?: unknown };
      if (typeof logs.stdout === 'string') io.stderr(redactString(logs.stdout));
      if (typeof logs.stderr === 'string') io.stderr(redactString(logs.stderr));
    }
    const result = isCommandResult(receipt) ? receipt
      : (await import('./output/receipt-projection.js')).projectReceipt(
        id!, receipt, { yes: selected?.getOptionValue('yes') === true, exitCode, confirmation,
          retryInvocation: selected ? retryInvocation(selected) : undefined },
      );
    if (result.status === 'success' && ['dev.plugin.create', 'dev.skill.create'].includes(id!)) {
      const data = result.data as Record<string, unknown>;
      const name = typeof data.pluginName === 'string' ? data.pluginName : selected?.args[0];
      if (name) for (const action of ['validate', 'test', 'build']) result.nextActions.push({ kind: 'command', argv: ['aw', 'dev', 'plugin', action, `plugins/${name}`], reason: 'Check and build the new source.', requiresConfirmation: false });
      result.nextActions.push({ kind: 'command', argv: ['aw', 'dev', 'catalog', 'build'], reason: 'Build the Catalog after checking the source.', requiresConfirmation: false });
    }
    if (isCommandResult(receipt) && result.status === 'blocked' && selected && isPublicResultCommandId(id)
      && 'confirmation' in result.data) {
      const effect = result.data.confirmation as Confirmation | null;
      if (effect?.required && !effect.provided) {
        const { buildConfirmationRetryAction, verifiedConfirmationRetrySpec } = await import('./output/confirmation-retry.js');
        const retry = verifiedConfirmationRetrySpec(id, retryInvocation(selected));
        if (retry) result.nextActions.push(buildConfirmationRetryAction(retry));
      }
    }
    const invalid = id === 'plugin.config.suggestions' ? exitCode === 2
      : result.diagnostics.some(({ code }) => code === 'unknownGuideTopic'
        || /invalidArguments|invalidOption|missingArgument|sensitiveConfigInputUnsupported/u.test(code));
    if (invalid && result.status !== 'partial') { result.status = 'failed'; result.data = {}; }
    const argumentError = invalid
      || (id === 'dev.review.prepare' && exitCode === 2 && result.status === 'failed');
    const code = await emit(result, argumentError);
    if (terminal && env.AW_NO_UPDATE_CHECK !== '1' && !presentation.help && !presentation.version
      && isPublicResultCommandId(id) && !id.startsWith('self.update.') && !id.startsWith('dev.eval.')) {
      try {
        const { remindUpdate } = await import('./commands/self-update.js');
        await remindUpdate(env, resolveCliPackageRoot(), program.version()!, io.stderr);
      } catch { /* An optional notification cannot change the command outcome. */ }
    }
    return code;
  } catch (error) {
    completeAuthorPhase(true);
    if (error instanceof CommanderError && error.exitCode === 0 && selected && !presentation.invalidShortCluster) {
      return emitHelp(selected);
    }
    const argumentError = error instanceof CommanderError || error instanceof WriteCommandRequestError;
    let raw = error as { code?: string; message?: string };
    if (id === 'plugin.config.get' && !argumentError) {
      const { ConfigProfileError } = await import('./utils/plugin-config-profiles.js');
      const { ConfigLayerError } = await import('./utils/config-platforms.js');
      if (error instanceof ConfigProfileError || error instanceof ConfigLayerError) {
        return emit(commandResult(id, {}, { status: 'blocked',
          diagnostics: [{ code: error.code, severity: 'error', message: error.message }],
          nextActions: error instanceof ConfigLayerError ? error.nextActions : [] }));
      }
      raw = await configFailureDiagnostic(error, options.env ?? process.env, options.cwd ?? process.cwd(), 'configReadFailed');
    } else if (id?.startsWith('plugin.config.') && !argumentError) {
      raw = await configMutationFailure(error, options.env ?? process.env, options.cwd ?? process.cwd());
    }
    const invalidOption = id !== 'dev.eval.materialize' && id !== 'plugin.config.suggestions'
      && (error instanceof InvalidArgumentError || error instanceof CommanderError && (error.code === 'commander.invalidArgument'
        || error.code === 'commander.conflictingOption' && id === 'plugin.remove' && selected?.args.length === 0));
    const code = argumentError ? invalidOption ? 'invalidOptionValue' : 'invalidArguments'
      : raw.code ?? (await import('./utils/catalog-generation-error.js')).catalogGenerationErrorCode(error);
    const blocked = code === 'confirmationRequired' || /unavailable|missing|stale|conflict|unsupported|identityMismatch/iu.test(code);
    let message = raw.message ?? 'The operation failed.';
    if (error instanceof CommanderError) {
      const field = raw.message?.match(/--([a-z][a-z-]*)/u)?.[1];
      if (error.exitCode === 0) message = selected ? 'Unknown option.' : 'Unknown command.';
      else if (error.code === 'commander.unknownOption') message = field ? `Unknown option --${field}.` : 'Unknown option.';
      else if (error.code === 'commander.unknownCommand') message = 'Unknown command.';
      else if (error.code === 'commander.invalidArgument') message = field ? `Invalid value for --${field}.` : 'Invalid argument value.';
      else if (error.code === 'commander.excessArguments') message = 'Too many positional arguments.';
      else if (error.code === 'commander.help') message = id ? `Missing subcommand. Run "aw ${id.replaceAll('.', ' ')} --help" for usage.` : 'Missing command. Run "aw --help" for usage.';
    }
    const preparedConfirmation = (error as { confirmation?: Confirmation })?.confirmation ?? confirmation;
    const unknownAuthoringChanges = (error as { authoringChanges?: unknown })?.authoringChanges === 'unknown';
    const data = { ...(preparedConfirmation ? { confirmation: preparedConfirmation } : {}), ...(unknownAuthoringChanges ? { changes: 'unknown' } : {}) };
    const failure = commandResult(isPublicResultCommandId(id) ? id : null, data, { status: unknownAuthoringChanges ? 'partial' : blocked ? 'blocked' : 'failed', diagnostics: [{ code, severity: 'error', message: safePublicMessage(message, code), ...(code === 'invalidOptionValue' ? { subject: { field: raw.message?.match(/--([a-z][a-z-]*)/u)?.[1] ?? 'option' } } : {}) }], nextActions: code === 'confirmationRequired' ? [{ kind: 'manual', message: 'Review the effects and repeat the command with --yes.' }] : [] });
    if (authoringNeedsConfirmation && failure.status === 'blocked' && selected && isPublicResultCommandId(id)) {
      const { buildConfirmationRetryAction, verifiedConfirmationRetrySpec } = await import('./output/confirmation-retry.js');
      const retry = verifiedConfirmationRetrySpec(id, retryInvocation(selected));
      if (retry) failure.nextActions = [buildConfirmationRetryAction(retry)];
    }
    // Existing schema v2 also identifies a *registered command group* when
    // argument parsing fails before reaching a leaf. Never echo raw argv.
    if (!isPublicResultCommandId(id)) failure.command = id;
    return emit(failure, argumentError);
  } finally {
    finishProgress();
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
