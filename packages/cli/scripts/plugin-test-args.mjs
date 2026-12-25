import path from 'node:path';

function stripDotSlash(value) {
  return value.startsWith('./') ? value.slice(2) : value;
}

export const PLUGIN_TEST_USAGE =
  'Usage: pnpm plugin:test <plugin...> | --all [--scope user|project] [--platform <target>|both] [--progress verbose|summary] [--test-name <pattern>] [--test-concurrency <workers>] [--test-shard <index/total>] [--test-shard-profile windows-ci] [--test-file <path> | --exclude-test-file <path>].';

export function parsePluginTestArgs(args, { platformTargets } = {}) {
  const parsed = {
    help: false,
    all: false,
    pluginNames: [],
    scope: 'user',
    platform: 'both',
    nativeMode: 'fixture',
    progressMode: 'verbose',
  };
  const positional = [];
  const validPlatforms = platformTargets ? new Set(platformTargets) : null;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      continue;
    } else if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      return parsed;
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
      if (!value || (validPlatforms && !validPlatforms.has(value) && value !== 'both')) {
        throw new Error(
          validPlatforms
            ? `--platform must be one of: ${[...validPlatforms].join(', ')}, both.`
            : '--platform requires a target platform or both.',
        );
      }
      parsed.platform = value;
    } else if (arg === '--native-mode') {
      const mode = args[++index];
      if (!['fixture', 'installed', 'source-candidate'].includes(mode ?? '')) {
        throw new Error('--native-mode must be fixture, installed, or source-candidate.');
      }
      parsed.nativeMode = mode;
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
      const file = value && stripDotSlash(value.replaceAll('\\', '/'));
      if (!file || value.startsWith('-') || path.isAbsolute(value) || file.split('/').includes('..')) {
        throw new Error(`${arg} requires a plugin-relative test file path.`);
      }
      if (arg === '--test-file') parsed.testFile = file;
      else parsed.excludeTestFile = file;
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
      throw new Error(`Unknown option "${arg}".\n${PLUGIN_TEST_USAGE}`);
    } else {
      positional.push(arg);
    }
  }

  if (parsed.all && positional.length > 0) {
    throw new Error('Use either <plugin...> or --all, not both.');
  }
  if (!parsed.all && positional.length === 0) {
    throw new Error(PLUGIN_TEST_USAGE);
  }
  parsed.pluginNames = [...new Set(positional)];
  if (parsed.testFile && (parsed.all || parsed.pluginNames.length !== 1 || parsed.excludeTestFile)) {
    throw new Error('--test-file requires one plugin and cannot be combined with --exclude-test-file.');
  }
  if (parsed.testShardProfile && (!parsed.all || !parsed.testShard?.endsWith('/3'))) {
    throw new Error('--test-shard-profile windows-ci requires --all and --test-shard <index/3>.');
  }
  if (parsed.nativeContext && parsed.nativeMode === 'installed') {
    throw new Error('--native-context requires fixture or source-candidate mode.');
  }
  return parsed;
}
