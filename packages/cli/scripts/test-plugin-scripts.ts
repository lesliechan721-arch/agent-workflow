import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import fs from 'fs-extra';
import { readNativeTool } from '@lesliechan721/aw-native-runtime/reader';
import type { prepareWindowsJobHelper } from '@lesliechan721/agent-skill-eval';
import {
  COMMAND_RUNTIME_CONFIG_READER,
  createNativeToolReaderSource,
  getCommandPackageInjectedReaders,
  getNativeToolConsumerClosure,
  loadPluginNativeToolClosure,
  isPlatformTarget,
  PLATFORM_TARGETS,
} from '@lesliechan721/aw-plugin-core/manifest';
import { assertSupportedNativeToolProtocol, prepareNativeToolContext, removeNativeToolEnvironment } from '../src/utils/native-tool-context.js';
import { readCommandRuntimeConfigReaderSource } from '../src/utils/managed-command-snapshots.js';

import { formatTestWorkers, nodeTestWorkerOptions } from './test-workers.mjs';
import { pluginTestReporterUrl } from './plugin-test-reporter.mjs';
import { pluginTestContextGuardUrl } from './plugin-test-context-guard.mjs';
import { preparePluginScriptDirectories } from '../src/utils/plugin-scripts.js';
import {
  buildPluginScriptSpawnEnv,
  bundleLocalPlugin,
  collectSensitivePluginConfigValues,
  discoverPlugins,
  formatManifestPlatformsForError,
  formatSupportedPlatforms,
  matchesPluginTestEntryGlob,
  prepareLocalPluginBundleSource,
  readPluginManifest,
  redactPluginScriptOutput,
  resolveAwHome,
  resolveCliPackageRoot,
  resolveEffectivePluginConfig,
  resolvePluginConfigStorePath,
  resolveSupportedPlatforms,
  scanNodeImportContract,
} from './plugin-staging.js';
import {
  createCatalogRuntimeImportResolver,
  type CatalogRuntimeImportResolver,
} from '../src/utils/catalog-runtime-projection.js';
import type {
  PluginConfigValue,
  PluginMeta,
  Scope,
} from './plugin-staging.js';
import type { NormalizedPluginManifest, PlatformTarget } from '../src/types.js';
import { resolvePluginMetaDependencyClosure } from '../src/utils/plugin-dependencies.js';
import { compilePluginConfigDefinition } from '../src/utils/manifest.js';
import { writePluginConfigStore } from '../src/utils/plugin-config.js';

type PluginTestPlatformSelection = PlatformTarget | 'both';
type NativeTestMode = 'fixture' | 'installed' | 'source-candidate';
type PluginTestProgressMode = 'verbose' | 'summary';

export interface PluginTestRunnerOptions {
  repoRoot?: string;
  nativePlatform?: NodeJS.Platform;
  nativePrepare?: typeof prepareWindowsJobHelper;
  env?: NodeJS.ProcessEnv;
  testConfigValues?: Record<string, PluginConfigValue>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface ParsedArgs {
  pluginName?: string;
  all: boolean;
  scope: Scope;
  platform: PluginTestPlatformSelection;
  testName?: string;
  testConcurrency?: string;
  testShard?: string;
  testShardProfile?: 'windows-ci';
  testFile?: string;
  excludeTestFile?: string;
  nativeMode: NativeTestMode;
  nativeContext?: string;
  progressMode: PluginTestProgressMode;
}

interface PreparedPluginTestBundle {
  pluginName: string;
  sourceRoot: string;
  baselineRoot: string;
  bundleRoot: string;
  manifest: NormalizedPluginManifest;
  runtimeContext: Awaited<ReturnType<typeof prepareLocalPluginBundleSource>>['runtimeContext'];
  cleanup(): Promise<void>;
}

interface StagedPluginTestBundleSource {
  pluginName: string;
  sourceRoot: string;
  baselineRoot: string;
  bundleRoot: string;
  stagedPlugin: PluginMeta;
  manifest: NormalizedPluginManifest;
  runtimeContext: Awaited<ReturnType<typeof prepareLocalPluginBundleSource>>['runtimeContext'];
  cleanup(): Promise<void>;
}

interface PreparedPluginTestSelection extends StagedPluginTestBundleSource {
  platforms: PlatformTarget[];
}

interface NodeTestResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

const NODE_RUNTIME_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const REPO_ROOT_ENV = 'AW_PLUGIN_TEST_REPO_ROOT';
const TEST_PLATFORM_ORDER: readonly PlatformTarget[] = ['codex', 'claude'];
// CI shard -> sorted Node file shard. Source: successful Windows run
// ef354b3d4c431890e33eddb269dc74b9441466ef
// https://github.com/lesliechan721-arch/agent-workflow/actions/runs/45778991935
// Estimate each plugin/target from complete AW_PLUGIN_TEST.elapsedMs and
// halve the explicitly independent file intervals. With ~147s pack smoke on
// shard 1, moving the two costly toolkit shards predicts 212/195/186s rather
// than 312/192/90s (test execution + pack smoke, not end-to-end job wall-time).
// dev-workflow has a single test file and uses the default Node shard order.
const WINDOWS_CI_NODE_TEST_SHARDS: ReadonlyMap<string, readonly [number, number, number]> = new Map([
  ['agent-skill-toolkit', [1, 3, 2]],
  ['aw-development-toolkit', [3, 1, 2]],
  ['git-toolkit', [3, 2, 1]],
]);

function resolveRepoRoot(): string {
  return path.resolve(resolveCliPackageRoot(), '..', '..');
}

function print(write: (text: string) => void, text: string): void {
  write(`${text}\n`);
}

function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    all: false,
    scope: 'user',
    platform: 'both',
    nativeMode: 'fixture',
    progressMode: 'verbose',
  };
  const positional: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      continue;
    } else if (arg === '--all') {
      parsed.all = true;
    } else if (arg === '--scope') {
      const value = args[++index];
      if (value !== 'user' && value !== 'project') {
        throw new Error('--scope must be one of: user, project.');
      }
      parsed.scope = value;
    } else if (arg === '--platform') {
      const value = args[++index];
      if (!isPlatformTarget(value) && value !== 'both') {
        throw new Error(`--platform must be one of: ${PLATFORM_TARGETS.join(', ')}, both.`);
      }
      parsed.platform = value;
    } else if (arg === '--native-mode') {
      const mode = args[++index];
      if (!['fixture', 'installed', 'source-candidate'].includes(mode ?? '')) throw new Error('--native-mode must be fixture, installed, or source-candidate.');
      parsed.nativeMode = mode as NativeTestMode;
    } else if (arg === '--native-context') {
      const value = args[++index];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires an explicit path.`);
      parsed.nativeContext = path.resolve(value);
    } else if (arg === '--test-name') {
      parsed.testName = args[++index];
      if (!parsed.testName) {
        throw new Error('--test-name requires a pattern.');
      }
    } else if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) {
      parsed.testConcurrency = arg === '--test-concurrency' ? args[++index] : arg.slice('--test-concurrency='.length);
      if (parsed.testConcurrency === undefined) {
        throw new Error('--test-concurrency requires a worker count.');
      }
    } else if (arg === '--test-file' || arg === '--exclude-test-file') {
      const value = args[++index];
      if (!value || value.startsWith('-') || path.isAbsolute(value) || value.split(/[\\/]/).includes('..')) {
        throw new Error(`${arg} requires a plugin-relative test file path.`);
      }
      if (arg === '--test-file') parsed.testFile = stripDotSlash(value).replaceAll('\\', '/');
      else parsed.excludeTestFile = stripDotSlash(value).replaceAll('\\', '/');
    } else if (arg === '--test-shard-profile' || arg.startsWith('--test-shard-profile=')) {
      const value = arg === '--test-shard-profile' ? args[++index] : arg.slice('--test-shard-profile='.length);
      if (value !== 'windows-ci') {
        throw new Error('--test-shard-profile must be windows-ci.');
      }
      parsed.testShardProfile = value;
    } else if (arg === '--test-shard' || arg.startsWith('--test-shard=')) {
      const value = arg === '--test-shard' ? args[++index] : arg.slice('--test-shard='.length);
      const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? '');
      const shardIndex = Number(match?.[1]);
      const total = Number(match?.[2]);
      if (!match || !Number.isSafeInteger(shardIndex) || !Number.isSafeInteger(total) || shardIndex > total) {
        throw new Error('--test-shard must be index/total with positive safe integers and index <= total.');
      }
      parsed.testShard = value;
    } else if (arg === '--progress' || arg.startsWith('--progress=')) {
      const value = arg === '--progress' ? args[++index] : arg.slice('--progress='.length);
      if (value !== 'verbose' && value !== 'summary') {
        throw new Error('--progress must be one of: verbose, summary.');
      }
      parsed.progressMode = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}".`);
    } else {
      positional.push(arg);
    }
  }

  if (parsed.all && positional.length > 0) {
    throw new Error('Use either <plugin> or --all, not both.');
  }
  if (!parsed.all && positional.length !== 1) {
    throw new Error('Usage: pnpm plugin:test <plugin> | --all [--scope user|project] [--platform <target>|both] [--progress verbose|summary] [--test-name <pattern>] [--test-concurrency <workers>] [--test-shard <index/total>] [--test-shard-profile windows-ci] [--test-file <path> | --exclude-test-file <path>].');
  }
  if (parsed.testFile && (parsed.all || parsed.excludeTestFile)) {
    throw new Error('--test-file requires one plugin and cannot be combined with --exclude-test-file.');
  }
  if (parsed.testShardProfile && (!parsed.all || !parsed.testShard?.endsWith('/3'))) {
    throw new Error('--test-shard-profile windows-ci requires --all and --test-shard <index/3>.');
  }
  if (parsed.all && positional.length !== 0) {
    throw new Error('Use either <plugin> or --all, not both.');
  }
  if (parsed.nativeContext && parsed.nativeMode === 'installed') throw new Error('--native-context requires fixture or source-candidate mode.');
  parsed.pluginName = positional[0];
  return parsed;
}

function stripDotSlash(value: string): string {
  return value.startsWith('./') ? value.slice(2) : value;
}

function normalizeRelativePath(value: string): string {
  return stripDotSlash(value).split(path.sep).join('/');
}

async function listFiles(rootDir: string): Promise<string[]> {
  const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const nested = await listFiles(entryPath);
      files.push(...nested.map((file) => path.join(entry.name, file).split(path.sep).join('/')));
    } else {
      files.push(entry.name);
    }
  }
  return files.sort();
}

async function matchTestEntries(rootDir: string, globs: string[] | undefined): Promise<string[]> {
  if (!globs || globs.length === 0) {
    return [];
  }
  const files = await listFiles(rootDir);
  return files.filter((file) => globs.some((glob) => matchesPluginTestEntryGlob(file, glob))).sort();
}

// Source-side metadata, not a lifecycle manifest field. Exact paths ensure a
// renamed/new test never silently inherits an independent classification.
async function readTargetAgnosticEntries(sourceRoot: string, declared: string[]): Promise<Set<string>> {
  const file = path.join(sourceRoot, '.agents-plugin', 'test-platform-agnostic.json');
  if (!(await fs.pathExists(file))) return new Set();
  const entries: unknown = await fs.readJson(file);
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string' || !declared.includes(entry))) {
    throw new Error(`${file} must list exact declared test file paths.`);
  }
  return new Set(entries);
}

function selectNodeShard(entries: string[], shard?: string): string[] {
  if (!shard) return entries;
  const [index, total] = shard.split('/').map(Number);
  // Retain Node's sorted whole-file round-robin allocation across all batches.
  // Splitting by target dependence before sharding would change the mapping.
  return entries.filter((_entry, position) => position % total === index - 1);
}

async function resolvePluginRuntimeSourceSet(
  repoRoot: string,
  initialPlugins: readonly PluginMeta[],
): Promise<PluginMeta[]> {
  const plugins = new Map(initialPlugins.map((plugin) => [plugin.manifest.name, plugin]));
  const queue = [...initialPlugins];
  while (queue.length > 0) {
    const plugin = queue.shift();
    if (!plugin) continue;
    const references = [
      ...(plugin.manifest.dependencies ?? []).map((dependency) => ({ plugin: dependency })),
      ...(plugin.manifest.buildConfig?.buildImports ?? []),
      ...(plugin.manifest.buildConfig?.skillRuntimeFiles ?? [])
        .map((entry) => entry.import)
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry)),
    ];
    for (const reference of references) {
      if (reference.plugin.startsWith('@aw/') || plugins.has(reference.plugin)) continue;
      const provider = await readPluginManifest(path.join(repoRoot, 'plugins', reference.plugin));
      plugins.set(provider.manifest.name, provider);
      queue.push(provider);
    }
  }
  const sourceSet = [...plugins.values()];
  resolvePluginMetaDependencyClosure(sourceSet, initialPlugins.map((plugin) => plugin.manifest.name));
  return sourceSet;
}

async function stagePluginTestBundleSource(
  plugin: PluginMeta,
  runtimeResolver: CatalogRuntimeImportResolver,
): Promise<StagedPluginTestBundleSource> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-plugin-test-bundle-'));
  const prepared = await prepareLocalPluginBundleSource(plugin, {
    buildMode: 'staging',
    runtimeResolver,
  });
  try {
    return {
      pluginName: prepared.plugin.manifest.name,
      sourceRoot: plugin.rootDir,
      baselineRoot: prepared.plugin.rootDir,
      bundleRoot: path.join(tempRoot, 'bundle'),
      stagedPlugin: prepared.plugin,
      manifest: prepared.plugin.manifest,
      runtimeContext: prepared.runtimeContext,
      cleanup: async () => {
        await prepared.cleanup();
        await fs.remove(tempRoot);
      },
    };
  } catch (error) {
    await prepared.cleanup();
    await fs.remove(tempRoot);
    throw error;
  }
}

async function buildPreparedPluginTestBundle(
  staged: StagedPluginTestBundleSource,
): Promise<PreparedPluginTestBundle> {
  const result = await bundleLocalPlugin(staged.stagedPlugin, staged.bundleRoot, {
    buildMode: 'prepared',
    preparedRuntimeContext: staged.runtimeContext,
  });
  return {
    pluginName: result.plugin.manifest.name,
    sourceRoot: staged.sourceRoot,
    baselineRoot: staged.baselineRoot,
    bundleRoot: staged.bundleRoot,
    manifest: result.plugin.manifest,
    runtimeContext: staged.runtimeContext,
    cleanup: staged.cleanup,
  };
}

function platformSelectionError(options: {
  pluginName: string;
  selection: PluginTestPlatformSelection;
  manifest: NormalizedPluginManifest;
}): Error {
  const supportedPlatforms = resolveSupportedPlatforms(options.manifest);
  return new Error(
    `Cannot run plugin tests for "${options.pluginName}" with --platform=${options.selection}: staging manifest ${formatManifestPlatformsForError(options.manifest)} resolves to supported platforms=${formatSupportedPlatforms(supportedPlatforms)}.`,
  );
}

function resolveSelectedPlatforms(
  manifest: NormalizedPluginManifest,
  selection: PluginTestPlatformSelection,
  pluginName: string,
): PlatformTarget[] {
  const supportedPlatforms = resolveSupportedPlatforms(manifest);
  if (selection === 'both') {
    const platforms = TEST_PLATFORM_ORDER.filter((platform) => supportedPlatforms.has(platform));
    if (platforms.length === 0 && manifest.kind !== 'command') {
      throw platformSelectionError({ pluginName, selection, manifest });
    }
    return platforms;
  }

  if (!supportedPlatforms.has(selection)) {
    throw platformSelectionError({ pluginName, selection, manifest });
  }
  return [selection];
}

function isExplicitSinglePlatformSelection(
  selection: PluginTestPlatformSelection,
): selection is PlatformTarget {
  return isPlatformTarget(selection);
}

async function copyTestsIntoBundle(options: {
  baselineRoot: string;
  bundleRoot: string;
  entries: string[];
  manifest: NormalizedPluginManifest;
}): Promise<void> {
  const entries = options.entries.map((entry) => normalizeRelativePath(entry));
  const baselineFiles = await listFiles(options.baselineRoot);
  const bundleFiles = await listFiles(options.bundleRoot);
  const baselineFileSet = new Set(baselineFiles);
  const bundleFileSet = new Set(bundleFiles);
  for (const entry of entries) {
    if (await fs.pathExists(path.join(options.bundleRoot, entry))) {
      throw new Error(`Test entry "${entry}" conflicts with a runtime bundle file.`);
    }
  }

  const filePaths = [...new Set([...baselineFiles, ...bundleFiles])];
  const scanFiles: Record<string, string> = {};
  await Promise.all(filePaths
    .filter((file) => (
      NODE_RUNTIME_EXTENSIONS.has(path.posix.extname(file).toLowerCase())
      || path.posix.basename(file) === 'package.json'
    ))
    .map(async (file) => {
      const root = bundleFileSet.has(file) ? options.bundleRoot : options.baselineRoot;
      scanFiles[file] = await fs.readFile(path.join(root, file), 'utf8');
    }));
  const { dependencies, devDependencies } = await readPackageDependencyNames(
    options.bundleRoot,
    options.manifest,
  );
  const injectedCommandReaders = getCommandPackageInjectedReaders(options.manifest);
  const scan = scanNodeImportContract({
    files: scanFiles,
    filePaths,
    entryFiles: entries,
    dependencies,
    devDependencies,
    allowDevDependencies: Boolean(options.manifest.scripts?.node?.packageRoot),
    runtimeConfigSkillRoots: options.manifest.artifacts?.sourceDirs ?? [],
    injectedCommandReaders,
  });
  if (scan.errors.length > 0) {
    throw new Error(`Invalid plugin test imports:\n${scan.errors.join('\n')}`);
  }

  for (const file of scan.files) {
    if (bundleFileSet.has(file)) {
      continue;
    }
    if (!baselineFileSet.has(file)) {
      throw new Error(`Missing test file "${file}".`);
    }
    const targetPath = path.join(options.bundleRoot, file);
    await fs.ensureDir(path.dirname(targetPath));
    await fs.copyFile(path.join(options.baselineRoot, file), targetPath);
  }
  if (injectedCommandReaders) {
    for (const file of injectedCommandReaders.paths) {
      const source = file === COMMAND_RUNTIME_CONFIG_READER
        ? await readCommandRuntimeConfigReaderSource()
        : createNativeToolReaderSource();
      await fs.outputFile(path.join(options.bundleRoot, injectedCommandReaders.sourceDir, file), source, { flag: 'wx' });
    }
  }
}

async function readPackageDependencyNames(
  bundleRoot: string,
  manifest: NormalizedPluginManifest,
): Promise<{ dependencies: string[]; devDependencies: string[] }> {
  const packageRoot = manifest.scripts?.node?.packageRoot;
  if (!packageRoot) {
    return { dependencies: [], devDependencies: [] };
  }
  const packageJson = await fs.readJson(path.join(bundleRoot, stripDotSlash(packageRoot), 'package.json'));
  const dependencies = packageJson.dependencies && typeof packageJson.dependencies === 'object'
    ? Object.keys(packageJson.dependencies)
    : [];
  const devDependencies = packageJson.devDependencies && typeof packageJson.devDependencies === 'object'
    ? Object.keys(packageJson.devDependencies)
    : [];
  return { dependencies, devDependencies };
}

async function copyTestPackageNodeModules(options: {
  baselineRoot: string;
  bundleRoot: string;
  manifest: NormalizedPluginManifest;
}): Promise<void> {
  const packageRoot = options.manifest.scripts?.node?.packageRoot;
  if (!packageRoot) {
    return;
  }
  const sourcePackageRoot = path.join(options.baselineRoot, stripDotSlash(packageRoot));
  const targetPackageRoot = path.join(options.bundleRoot, stripDotSlash(packageRoot));
  const sourceNodeModules = path.join(sourcePackageRoot, 'node_modules');
  if (!(await fs.pathExists(sourceNodeModules))) {
    return;
  }

  const targetNodeModules = path.join(targetPackageRoot, 'node_modules');
  await fs.remove(targetNodeModules);
  await fs.copy(sourceNodeModules, targetNodeModules, { dereference: false });
}

async function writeTestContext(options: {
  referencePlugins: readonly PluginMeta[];
  bundleRoot: string;
  sourceRoot: string;
  manifest: NormalizedPluginManifest;
  platform: PlatformTarget;
  scope: Scope;
  projectRoot: string;
  env: NodeJS.ProcessEnv;
  tempDir: string;
  testConfigValues?: Record<string, PluginConfigValue>;
}): Promise<{ contextPath: string; sensitiveValues: string[] }> {
  const sourceId = 'plugin-test';
  const logicalIdentity = 'plugin-test';
  const sourceIdentity = `sha256:${crypto.createHash('sha256')
    .update(`${sourceId}/${options.manifest.name}`, 'utf8')
    .digest('hex')}`;
  const configStorePath = resolvePluginConfigStorePath({
    sourceId,
    pluginName: options.manifest.name,
    scope: 'user',
    cwd: options.projectRoot,
    env: options.env,
  });
  const configStores = { user: configStorePath, project: configStorePath };
  if (options.manifest.config?.fields) {
    await writePluginConfigStore({
      sourceId,
      sourceIdentity,
      pluginName: options.manifest.name,
      scope: 'user',
      cwd: options.projectRoot,
      env: options.env,
      values: options.testConfigValues ?? {},
    });
  }
  const effective = options.manifest.config?.fields
    ? await resolveEffectivePluginConfig({
        referenceContext: {
          plugin: options.manifest.name,
          dependencies: options.manifest.dependencies ?? [],
          plugins: Object.fromEntries(options.referencePlugins.map((plugin) => {
            const definition = compilePluginConfigDefinition(plugin.manifest.config ?? { fields: {} }, options.platform);
            return [plugin.manifest.name, {
              definition,
              dependencies: plugin.manifest.dependencies ?? [],
              values: Object.fromEntries(Object.entries(definition.fields)
                .flatMap(([key, field]) => field.default === undefined ? [] : [[key, field.default]])),
            }];
          })),
        },
        sourceId,
        sourceIdentity,
        logicalIdentity,
        manifest: options.manifest,
        platform: options.platform,
        context: options.scope,
        cwd: options.projectRoot,
        env: options.env,
      })
    : { values: {}, sources: {}, schema: undefined, issues: [] };
  const contextPath = path.join(options.tempDir, 'context.json');
  await fs.writeJson(contextPath, {
    version: 1,
    event: 'test',
    plugin: {
      name: options.manifest.name,
      version: options.manifest.version,
      rootDir: options.bundleRoot,
      sourceId,
      sourceIdentity,
      logicalIdentity,
      pluginId: `${sourceId}/${options.manifest.name}`,
    },
    sourceRoot: options.sourceRoot,
    platform: options.platform,
    scope: options.scope,
    cwd: options.projectRoot,
    paths: {
      awHome: resolveAwHome(options.env),
      configStores,
    },
    config: {
      values: effective.values,
      sources: effective.sources,
      schema: effective.schema,
      issues: effective.issues,
    },
    script: {
      source: 'plugin-test',
      runner: 'node',
      path: null,
    },
    artifacts: [],
  }, { spaces: 2 });
  try {
    await fs.chmod(contextPath, 0o600);
  } catch {
    // Best effort.
  }
  return {
    contextPath,
    sensitiveValues: collectSensitivePluginConfigValues(options.manifest, effective.values as Record<string, PluginConfigValue>, options.platform),
  };
}

function runNodeTest(options: {
  testFiles: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  testName?: string;
  targetAgnostic: boolean;
  workers: ReturnType<typeof nodeTestWorkerOptions>;
  stdout: (text: string) => void;
  progress: (event: Record<string, unknown>) => void;
}): Promise<NodeTestResult> {
  const workers = options.workers;
  options.stdout(formatTestWorkers('plugin-node-test', workers));
  return new Promise((resolve, reject) => {
    const args = ['--test', '--test-reporter', pluginTestReporterUrl];
    if (workers.maxWorkers !== null) {
      args.push(`--test-concurrency=${workers.maxWorkers}`);
    }
    if (options.testName) {
      args.push('--test-name-pattern', options.testName);
    }
    if (options.targetAgnostic) args.push('--import', pluginTestContextGuardUrl(options.testFiles));
    args.push(...options.testFiles);
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    const progressStream = child.stdio[3] as import('node:stream').Readable;
    const progressLines = createInterface({ input: progressStream });
    progressLines.on('line', (line) => {
      options.progress(JSON.parse(line) as Record<string, unknown>);
    });
    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr!.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });
  });
}

async function runPreparedPluginTests(options: {
  referencePlugins: readonly PluginMeta[];
  prepared: PreparedPluginTestBundle;
  native: Pick<ParsedArgs, 'nativeMode' | 'nativeContext'>;
  nativePlatform?: NodeJS.Platform;
  nativePrepare?: typeof prepareWindowsJobHelper;
  scope: Scope;
  platform?: PlatformTarget;
  entries: string[];
  bundleEntries: string[];
  testName?: string;
  testConcurrency?: string;
  testShard?: string;
  nodeTestShard?: string;
  testShardProfile?: ParsedArgs['testShardProfile'];
  progressMode: PluginTestProgressMode;
  env: NodeJS.ProcessEnv;
  testConfigValues?: Record<string, PluginConfigValue>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}): Promise<number> {
  const { entries, nodeTestShard } = options;
  const target = options.platform ?? 'target-platform-agnostic';
  if (entries.length === 0) {
    print(options.stdout, `${options.prepared.pluginName} / ${target}: skipped (no tests matched)`);
    return 0;
  }

  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-plugin-test-run-'));
  try {
    let bundleRoot = path.join(runRoot, 'bundle');
    const projectRoot = path.join(runRoot, 'project');
    const awHome = path.join(runRoot, 'aw-home');
    const tempDir = path.join(runRoot, 'tmp');
    await fs.copy(options.prepared.bundleRoot, bundleRoot);
    bundleRoot = await fs.realpath(bundleRoot);
    await copyTestPackageNodeModules({
      baselineRoot: options.prepared.baselineRoot,
      bundleRoot,
      manifest: options.prepared.manifest,
    });
    await fs.ensureDir(projectRoot);
    if (options.scope === 'project') {
      await fs.outputFile(path.join(projectRoot, 'pnpm-workspace.yaml'), 'packages: []\n');
    }
    await fs.ensureDir(awHome);
    await fs.ensureDir(tempDir);
    await preparePluginScriptDirectories(tempDir);
    const canonicalProjectRoot = await fs.realpath(projectRoot);
    // Keep the original test staging/import closure. Tests may dynamically
    // read support files brought in by a different declared test entry.
    await copyTestsIntoBundle({
      baselineRoot: options.prepared.baselineRoot,
      bundleRoot,
      entries: options.bundleEntries,
      manifest: options.prepared.manifest,
    });

    const env = {
      ...options.env,
      AW_HOME: awHome,
      NODE_PATH: '',
    } as NodeJS.ProcessEnv;
    const writtenContext = options.platform ? await writeTestContext({
      referencePlugins: options.referencePlugins,
      bundleRoot,
      sourceRoot: options.prepared.sourceRoot,
      manifest: options.prepared.manifest,
      platform: options.platform,
      scope: options.scope,
      projectRoot: canonicalProjectRoot,
      env,
      tempDir,
      testConfigValues: options.testConfigValues,
    }) : { contextPath: '', sensitiveValues: [] };
    const spawnEnv = buildPluginScriptSpawnEnv({
      commandEnv: env,
      contextPath: writtenContext.contextPath,
      tempDir,
      plugin: {
        name: options.prepared.manifest.name,
        version: options.prepared.manifest.version,
      },
      event: 'test',
      platform: options.platform,
      scope: options.scope,
      bundleRoot,
    });
    if (!options.platform) {
      delete spawnEnv.AW_PLUGIN_CONTEXT;
      delete spawnEnv.AW_PLUGIN_PLATFORM;
    }
    spawnEnv.NODE_PATH = '';
    removeNativeToolEnvironment(spawnEnv);
    const closure = getNativeToolConsumerClosure(await loadPluginNativeToolClosure(bundleRoot, options.prepared.manifest), 'plugin-test', 'node');
    const nativePlatform = options.nativePlatform ?? process.platform;
    let nativeContext: import('../src/utils/native-tool-context.js').NativeToolContext;
    if (closure && nativePlatform === 'win32' && options.native.nativeMode !== 'installed') {
      const fixturePath = options.native.nativeContext;
      if (!fixturePath) throw new Error('Windows fixture and source-candidate tests require --native-context <file>.');
      const stat = await fs.lstat(fixturePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024) throw new Error('nativeContextInvalid');
      const text = await fs.readFile(fixturePath, 'utf8');
      const fixture = JSON.parse(text) as import('../src/utils/native-tool-context.js').NativeToolContext;
      const expected = closure.definitions.map((definition) => definition.key).sort();
      if (!fixture.tools || JSON.stringify(Object.keys(fixture.tools).sort()) !== JSON.stringify(expected)) throw new Error('nativeContextInvalid');
      for (const definition of closure.definitions) {
        assertSupportedNativeToolProtocol(definition.protocol);
        const tool = readNativeTool(definition.key, definition.protocol, { AW_NATIVE_TOOL_CONTEXT: text });
        if (tool.state !== 'ready' && closure.consumers.some((consumer) => consumer.tools.some((binding) => binding.key === definition.key && binding.policy === 'required'))) throw new Error('nativeContextInvalid');
      }
      nativeContext = fixture;
    } else {
      nativeContext = await prepareNativeToolContext({ closure, kind: 'plugin-test', keys: ['node'],
        platform: nativePlatform, prepare: options.nativePrepare });
    }
    if (nativeContext.tools && Object.keys(nativeContext.tools).length > 0) spawnEnv.AW_NATIVE_TOOL_CONTEXT = JSON.stringify(nativeContext);
    spawnEnv.AW_PLUGIN_TEST_NATIVE_MODE = options.native.nativeMode;
    // This opt-in belongs to the test runner, not the plugin lifecycle's
    // environment contract. Keep all other host variables isolated.
    if (options.env.AW_SUBAGENT_COMMUNICATION_DIAGNOSTICS === '1') {
      spawnEnv.AW_SUBAGENT_COMMUNICATION_DIAGNOSTICS = '1';
    }

    const testFiles = entries.map((entry) => path.join(bundleRoot, entry));
    const started = performance.now();
    const summaryCounts = { passed: 0, failed: 0, skipped: 0 };
    const emitProgress = (event: Record<string, unknown>): void => {
      const file = typeof event.file === 'string' ? path.relative(bundleRoot, event.file).split(path.sep).join('/') : undefined;
      const name = event.name === event.file ? file : event.name;
      const line = JSON.stringify({
        plugin: options.prepared.pluginName, platform: target,
        elapsedMs: Math.round(performance.now() - started), ...event, file, name,
      }, (_key, value: unknown) => {
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return value;
        const redacted = redactPluginScriptOutput(String(value), writtenContext.sensitiveValues);
        return redacted === String(value) ? value : redacted;
      });
      options.stdout(`AW_PLUGIN_TEST ${line}\n`);
    };
    const progress = (event: Record<string, unknown>): void => {
      const kind = event.event;
      const isFileWrapper = typeof event.file === 'string' && event.name === event.file;
      if (!isFileWrapper) {
        if (kind === 'pass') {
          if (event.skip) summaryCounts.skipped += 1;
          else summaryCounts.passed += 1;
        } else if (kind === 'fail') {
          summaryCounts.failed += 1;
        }
      }
      if (options.progressMode === 'summary' && (kind === 'dequeue' || kind === 'pass' || kind === 'diagnostic')) {
        return;
      }
      emitProgress(event);
    };
    emitProgress({
      event: 'start', files: entries, shard: options.testShard,
      ...(options.testShardProfile ? { nodeShard: nodeTestShard } : {}),
    });
    const preferred = closure?.consumers.flatMap((consumer) => consumer.tools.filter((binding) => binding.policy === 'preferred' && binding.platforms.includes(nativePlatform as 'win32'))) ?? [];
    if (options.native.nativeMode !== 'fixture' && preferred.some((binding) => nativeContext.tools[binding.key]?.state !== 'ready')) throw new Error('nativePreferredContractUnavailable');
    const backendEnvironments = [spawnEnv];
    if (preferred.some((binding) => nativeContext.tools[binding.key]?.state === 'ready')) {
      const portableContext = { schemaVersion: 1, tools: { ...nativeContext.tools } };
      for (const binding of preferred) portableContext.tools[binding.key] = { state: 'unavailable', protocol: nativeContext.tools[binding.key]!.protocol, code: 'nativePortableContract' };
      backendEnvironments.push({ ...spawnEnv, AW_NATIVE_TOOL_CONTEXT: JSON.stringify(portableContext) });
    }
    const heartbeat = setInterval(() => emitProgress(
      options.progressMode === 'summary' ? { event: 'running', ...summaryCounts } : { event: 'running' },
    ), 30_000);
    let result: NodeTestResult = { exitCode: 0, stdout: '', stderr: '' };
    try {
      for (const [index, backendEnv] of backendEnvironments.entries()) {
        if (Object.keys(nativeContext.tools).length > 0) emitProgress({ event: 'native-backend', mode: options.native.nativeMode, backend: index === 1 ? 'portable' : Object.values(nativeContext.tools).some((tool) => tool.state === 'ready') ? 'native' : 'portable' });
        const attempt = await runNodeTest({
          testFiles,
          cwd: canonicalProjectRoot,
          env: backendEnv,
          testName: options.testName,
          targetAgnostic: !options.platform,
          workers: nodeTestWorkerOptions({ env: options.env, explicit: options.testConcurrency }),
          stdout: options.stdout,
          progress,
        });
        result = { exitCode: attempt.exitCode === 0 ? result.exitCode : attempt.exitCode, stdout: result.stdout + attempt.stdout, stderr: result.stderr + attempt.stderr };
      }
    } finally { clearInterval(heartbeat); }
    if (options.progressMode === 'summary') {
      emitProgress({ event: 'summary', files: entries.length, ...summaryCounts, exitCode: result.exitCode ?? 1 });
    }
    const stdout = redactPluginScriptOutput(result.stdout, writtenContext.sensitiveValues);
    const stderr = redactPluginScriptOutput(result.stderr, writtenContext.sensitiveValues);
    if (stdout.trim() && (options.progressMode !== 'summary' || result.exitCode !== 0)) {
      options.stdout(stdout);
    }
    if (stderr.trim()) {
      options.stderr(stderr);
    }
    if (result.exitCode === 0) {
      const coverage = options.testShard
        ? `test shard ${options.testShard}`
        : `${entries.length} test file${entries.length === 1 ? '' : 's'}`;
      print(options.stdout, `${options.prepared.pluginName} / ${target}: passed (${coverage})`);
      return 0;
    }
    print(options.stderr, `${options.prepared.pluginName} / ${target}: failed`);
    return result.exitCode ?? 1;
  } finally {
    await fs.remove(runRoot);
  }
}

async function preparePluginSelection(options: {
  plugin: PluginMeta;
  parsed: ParsedArgs;
  runtimeResolver: CatalogRuntimeImportResolver;
}): Promise<PreparedPluginTestSelection> {
  const staged = await stagePluginTestBundleSource(options.plugin, options.runtimeResolver);
  try {
    const platforms = resolveSelectedPlatforms(
      staged.manifest,
      options.parsed.platform,
      staged.pluginName,
    );
    return {
      ...staged,
      platforms,
    };
  } catch (error) {
    await staged.cleanup();
    throw error;
  }
}

async function runPreparedPluginSelection(options: {
  referencePlugins: readonly PluginMeta[];
  selection: PreparedPluginTestSelection;
  nativePlatform?: NodeJS.Platform;
  nativePrepare?: typeof prepareWindowsJobHelper;
  parsed: ParsedArgs;
  env: NodeJS.ProcessEnv;
  testConfigValues?: Record<string, PluginConfigValue>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}): Promise<number> {
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    await options.selection.cleanup();
  };

  try {
    const prepared = await buildPreparedPluginTestBundle(options.selection);
    try {
      const parsed = options.parsed;
      const matched = await matchTestEntries(prepared.baselineRoot, prepared.manifest.scripts?.tests?.node);
      if (parsed.testFile && !matched.includes(parsed.testFile)) {
        throw new Error(`No declared test file matches ${parsed.testFile}.`);
      }
      const independent = await readTargetAgnosticEntries(prepared.sourceRoot, matched);
      const entries = matched.filter((entry) => (!parsed.testFile || entry === parsed.testFile)
        && entry !== parsed.excludeTestFile);
      let nodeTestShard = parsed.testShard;
      if (parsed.testShardProfile && nodeTestShard) {
        const shardIndex = Number(nodeTestShard.split('/')[0]);
        nodeTestShard = `${WINDOWS_CI_NODE_TEST_SHARDS.get(prepared.pluginName)?.[shardIndex - 1] ?? shardIndex}/3`;
      }
      const selected = selectNodeShard(entries, nodeTestShard);
      if (entries.length > 0 && selected.length === 0) {
        print(options.stdout, `${prepared.pluginName}: passed (test shard ${parsed.testShard})`);
        return 0;
      }
      const batches: Array<{ platform?: PlatformTarget; entries: string[] }> = [];
      if (prepared.manifest.kind === 'command') {
        batches.push({ entries: selected });
      } else {
        const targetEntries = selected.filter((entry) => !independent.has(entry));
        const independentEntries = selected.filter((entry) => independent.has(entry));
        if (independentEntries.length > 0) batches.push({ entries: independentEntries });
        if (targetEntries.length > 0 || selected.length === 0) {
          for (const platform of options.selection.platforms) batches.push({ platform, entries: targetEntries });
        }
      }
      let exitCode = 0;
      for (const batch of batches) {
        const batchExitCode = await runPreparedPluginTests({
          referencePlugins: options.referencePlugins,
          prepared,
          native: parsed,
          nativePlatform: options.nativePlatform,
          nativePrepare: options.nativePrepare,
          scope: parsed.scope,
          ...batch,
          bundleEntries: entries,
          testName: parsed.testName,
          testConcurrency: parsed.testConcurrency,
          testShard: parsed.testShard,
          nodeTestShard,
          testShardProfile: parsed.testShardProfile,
          progressMode: parsed.progressMode,
          env: options.env,
          testConfigValues: options.testConfigValues,
          stdout: options.stdout,
          stderr: options.stderr,
        });
        if (batchExitCode !== 0) exitCode = batchExitCode;
      }
      return exitCode;
    } finally {
      await cleanup();
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function runPluginScriptTests(
  args: string[],
  options: PluginTestRunnerOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(args);
    nodeTestWorkerOptions({ env, explicit: parsed.testConcurrency });
  } catch (error) {
    print(stderr, error instanceof Error ? error.message : String(error));
    return 1;
  }
  const configuredRepoRoot = options.repoRoot ?? env[REPO_ROOT_ENV];
  const repoRoot = configuredRepoRoot ? path.resolve(configuredRepoRoot) : resolveRepoRoot();

  if (parsed.all) {
    const plugins = await discoverPlugins(repoRoot);
    const runtimeResolver = createCatalogRuntimeImportResolver(plugins);
    if (isExplicitSinglePlatformSelection(parsed.platform)) {
      const preparedSelections: PreparedPluginTestSelection[] = [];
      const failures: string[] = [];
      for (const plugin of plugins) {
        try {
          preparedSelections.push(await preparePluginSelection({ plugin, parsed, runtimeResolver }));
        } catch (error) {
          failures.push(
            `${plugin.manifest.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (failures.length > 0) {
        await Promise.all(preparedSelections.map(async (selection) => selection.cleanup()));
        failures.forEach((failure) => print(stderr, failure));
        return 1;
      }

      let exitCode = 0;
      for (const selection of preparedSelections) {
        try {
          const pluginExitCode = await runPreparedPluginSelection({
            referencePlugins: plugins,
            selection,
            nativePlatform: options.nativePlatform,
            nativePrepare: options.nativePrepare,
            parsed,
            env,
            testConfigValues: options.testConfigValues,
            stdout,
            stderr,
          });
          if (pluginExitCode !== 0) {
            exitCode = pluginExitCode;
          }
        } catch (error) {
          print(
            stderr,
            `${selection.pluginName}: ${error instanceof Error ? error.message : String(error)}`,
          );
          exitCode = 1;
        }
      }
      return exitCode;
    }

    let exitCode = 0;
    for (const plugin of plugins) {
      try {
        const selection = await preparePluginSelection({ plugin, parsed, runtimeResolver });
        const pluginExitCode = await runPreparedPluginSelection({
          referencePlugins: plugins,
          selection,
          nativePlatform: options.nativePlatform,
          nativePrepare: options.nativePrepare,
          parsed,
          env,
          testConfigValues: options.testConfigValues,
          stdout,
          stderr,
        });
        if (pluginExitCode !== 0) {
          exitCode = pluginExitCode;
        }
      } catch (error) {
        print(stderr, `${plugin.manifest.name}: ${error instanceof Error ? error.message : String(error)}`);
        exitCode = 1;
      }
    }
    return exitCode;
  }

  try {
    const plugin = await readPluginManifest(path.join(repoRoot, 'plugins', parsed.pluginName!));
    const sourceSet = await resolvePluginRuntimeSourceSet(repoRoot, [plugin]);
    const runtimeResolver = createCatalogRuntimeImportResolver(sourceSet);
    const selection = await preparePluginSelection({ plugin, parsed, runtimeResolver });
    return await runPreparedPluginSelection({
      referencePlugins: sourceSet,
      selection,
      nativePlatform: options.nativePlatform,
      nativePrepare: options.nativePrepare,
      parsed,
      env,
      testConfigValues: options.testConfigValues,
      stdout,
      stderr,
    });
  } catch (error) {
    print(stderr, error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const currentEntryPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentEntryPath) {
  runPluginScriptTests(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
