import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';

export const execFileAsync = promisify(execFile);
export const authoringBatchConcurrency = 4;

export async function mapWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  task: (value: T) => Promise<unknown>,
): Promise<void> {
  let nextIndex = 0;
  const failures: Array<{ index: number; reason: unknown }> = [];
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      const value = values[index];
      nextIndex += 1;
      try {
        await task(value!);
      } catch (reason) {
        failures.push({ index, reason });
      }
    }
  });
  await Promise.all(workers);
  failures.sort((left, right) => left.index - right.index);
  if (failures[0]) throw failures[0].reason;
}

// Keep Vitest's global test context serial. Only run child validators against
// independent copies of a fixed fixture, and let every child settle before
// afterEach removes the enclosing temp directory.
export async function validateFixtureVariants(
  pluginDir: string,
  variants: Record<string, (pluginDir: string) => Promise<void>>,
): Promise<void> {
  await mapWithConcurrency(Object.entries(variants), authoringBatchConcurrency, async ([name, validate]) => {
    const variantDir = path.join(path.dirname(pluginDir), 'variants', name, path.basename(pluginDir));
    await fs.copy(pluginDir, variantDir);
    await validate(variantDir);
  });
}

export async function cloneTempRepo(
  sourceRepo: string,
  targetRepo: string,
  distRoot?: string,
): Promise<void> {
  const distRel = path.join('packages', 'cli', 'dist');
  await fs.copy(sourceRepo, targetRepo, {
    filter: (sourcePath) => {
      const relative = path.relative(sourceRepo, sourcePath);
      return relative !== distRel && !relative.startsWith(`${distRel}${path.sep}`);
    },
  });
  if (distRoot) {
    await fs.ensureDir(path.join(targetRepo, 'packages', 'cli'));
    await fs.ensureSymlink(distRoot, path.join(targetRepo, 'packages', 'cli', 'dist'), 'dir');
  }
}

export function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
}

export function fixturePath(...segments: string[]): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'fixtures',
    ...segments,
  );
}

export function withManifestSchema<T extends Record<string, unknown>>(manifest: T): T {
  return {
    schemaVersion: 4,
    platforms: ['codex', 'claude'],
    ...manifest,
  };
}

export async function writeManifestOnlyPlugin(
  root: string,
  name: string,
  extensions: Record<string, unknown>,
): Promise<string> {
  const pluginDir = path.join(root, name);
  await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
  await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
    name,
    version: '0.1.0',
    description: `${name} test plugin.`,
    marketplace: {
      category: 'workflow',
      strict: true,
      policy: {
        installation: 'AVAILABLE',
        authentication: 'ON_INSTALL',
      },
    },
    extensions,
  }), { spaces: 2 });
  await fs.writeFile(path.join(pluginDir, 'README.md'), '# Test Plugin\n', 'utf8');
  return pluginDir;
}

export function validatePluginScriptPath(): string {
  return path.join(
    repoRoot(),
    'packages',
    'cli',
    'dist',
    'authoring',
    'scripts',
    'validate-plugin.mjs',
  );
}

export function authoringScriptPath(scriptName: string): string {
  return path.join(
    repoRoot(),
    'packages',
    'cli',
    'dist',
    'authoring',
    'scripts',
    scriptName,
  );
}

export async function runGit(root: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, {
    cwd: root,
    env: process.env,
    maxBuffer: 10 * 1024 * 1024,
  });
}

export async function ensureFixtureReadmes(pluginDir: string): Promise<void> {
  const pluginReadme = path.join(pluginDir, 'README.md');
  if (!(await fs.pathExists(pluginReadme))) {
    await fs.writeFile(pluginReadme, '# Test Plugin\n', 'utf8');
  }
  const skillsRoot = path.join(pluginDir, 'skills');
  if (!(await fs.pathExists(skillsRoot))) return;
  for (const entry of await fs.readdir(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillReadme = path.join(skillsRoot, entry.name, 'README.md');
    if (!(await fs.pathExists(skillReadme))) {
      await fs.writeFile(
        skillReadme,
        '# Test Skill\n',
        'utf8',
      );
    }
  }
}

export async function runValidatePlugin(
  pluginDir: string,
  extraArgs: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
) {
  await ensureFixtureReadmes(pluginDir);
  return execFileAsync('node', [validatePluginScriptPath(), pluginDir, ...extraArgs], {
    cwd: repoRoot(),
    env,
    maxBuffer: 10 * 1024 * 1024,
  });
}

export async function writeSourcePlugin(
  root: string,
  name: string,
  manifest: Record<string, unknown>,
  files: Record<string, string | Record<string, unknown>> = {},
): Promise<{ pluginDir: string; manifestPath: string }> {
  const pluginDir = path.join(root, name);
  const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');

  await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
  await fs.writeJson(manifestPath, withManifestSchema(manifest), { spaces: 2 });

  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(pluginDir, relativePath);
    await fs.ensureDir(path.dirname(absolutePath));
    if (typeof content === 'string') {
      await fs.writeFile(absolutePath, content, 'utf8');
    } else {
      await fs.writeJson(absolutePath, content, { spaces: 2 });
    }
  }

  await ensureFixtureReadmes(pluginDir);

  return { pluginDir, manifestPath };
}

export function createBaseManifest(
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 4,
    platforms: ['codex', 'claude'],
    name,
    version: '0.1.0',
    description: `${name} test plugin.`,
    marketplace: {
      category: 'workflow',
      strict: true,
      policy: {
        installation: 'AVAILABLE',
        authentication: 'ON_INSTALL',
      },
    },
    ...extra,
  };
}

export async function writeAuthoringPluginManifest(
  pluginDir: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
  await fs.writeJson(
    path.join(pluginDir, '.agents-plugin', 'plugin.json'),
    withManifestSchema(manifest),
    { spaces: 2 },
  );
}

export async function writeDynamicArtifactPlugin(
  root: string,
  options: {
    rendererRoleKey?: string;
    includeRoleKey?: boolean;
    omitCodexInvocationPolicy?: boolean;
    platforms?: string[] | null;
  } = {},
): Promise<{ pluginDir: string; manifestPath: string }> {
  const rendererRoleKey = options.rendererRoleKey ?? 'fixture-researcher';
  return writeSourcePlugin(root, 'dynamic-authoring-test', createBaseManifest('dynamic-authoring-test', {
    ...(options.platforms === null ? {} : { platforms: options.platforms ?? ['codex'] }),
    skills: './skills',
    scripts: { artifacts: { render: { runner: 'node', path: './scripts/render-artifacts.mjs' } } },
    config: { fields: {
      enableInstruction: { type: 'boolean', default: true },
      explorerModel: { type: 'string', default: 'gpt-5.4-mini' },
    } },
    artifacts: { configKeys: ['enableInstruction', 'explorerModel'] },
  }), {
    'scripts/render-artifacts.mjs': [
      "import sourceFs from 'node:fs';",
      "const request = JSON.parse(sourceFs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));",
      'const components = [], omitted = [], unmet = [];',
      'const candidates = [{id:"lightweight-instruction",kind:"instruction",name:"lightweight-instruction",content:{title:"Read-only work",content:"Use the explorer for read-only work.",coverage:["main"]}},',
      `{id:"fixture-researcher-role",kind:"agent",${options.includeRoleKey === false ? '' : `name:${JSON.stringify(rendererRoleKey)},`}content:{description:"Read-only explorer.",prompt:"Read only. Do not edit files.",model:request.config.values.explorerModel}}];`,
      'for (const component of candidates) {',
      '  if (!request.allowedOutputKinds.includes(component.kind)) continue;',
      '  if (component.kind === "instruction" && !request.config.values.enableInstruction) { omitted.push({id:component.id,kind:component.kind,reason:"config-disabled"}); continue; }',
      '  const requirements = [{feature:`component.kind.${component.kind}`}, ...(component.kind === "agent" ? [{feature:"agent.execution",values:["isolated-context"]},{feature:"agent.prompt-mode",values:["host-default"]},{feature:"agent.model"}] : [{feature:"instruction.coverage",values:["main"]}])];',
      '  const gaps = requirements.filter(requirement => { const fact = requirement.feature.startsWith("component.kind.") ? request.platformCapabilities.kinds[component.kind] : request.platformCapabilities.features[requirement.feature]; return fact?.status !== "supported" || requirement.values?.some(value => !fact.values?.includes(value)); });',
      '  if (component.name === undefined || component.name.includes("/")) components.push(component);',
      '  else if (gaps.length) unmet.push({id:component.id,kind:component.kind,name:component.name,requiredFeatures:gaps,reasonCode:"interface-unsupported"});',
      '  else components.push(component);',
      '}',
      'process.stdout.write(JSON.stringify({version:3,components,omitted,unmet}));',
    ].join('\n'),
    'skills/dynamic-authoring-test/SKILL.md': '---\nname: dynamic-authoring-test\ndescription: Validate dynamic artifact authoring.\n---\nRead-only fixture.\n',
    'skills/dynamic-authoring-test/agents/openai.yaml': options.omitCodexInvocationPolicy
      ? 'interface: {}\n' : 'policy:\n  allow_implicit_invocation: false\n',
  });
}

export async function writeSlashCommandPlugin(
  root: string,
  options: {
    name: string;
    platforms?: string[] | null;
    commandFileName?: string;
    commandContent: string;
  },
): Promise<{ pluginDir: string; manifestPath: string }> {
  const { name, commandFileName = 'review.md', commandContent } = options;
  return writeSourcePlugin(
    root,
    name,
    createBaseManifest(name, {
      slashCommands: './slash-commands',
      ...(options.platforms === null ? {} : { platforms: options.platforms ?? ['codex'] }),
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',
        },
      },
      interface: {
        displayName: name,
        shortDescription: `${name} slash command fixture`,
        capabilities: ['Slash Commands'],
      },
    }),
    {
      [path.posix.join('slash-commands', commandFileName)]: commandContent,
    },
  );
}
