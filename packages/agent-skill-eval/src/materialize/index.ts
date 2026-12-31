import path from 'node:path';
import fs from 'node:fs/promises';
import { readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';
import { computeCanonicalDirectoryDigest } from '@lesliechan721/aw-plugin-core/skill-digest';
import { copyTree, ensure, EvalError, relative, safePath, save, segment, withCleanup } from '../common.js';
import { bool, list, one, shape, string } from '../validate.js';
import { execute } from '../drivers/process.js';
import { sandbox } from '../runner/environment.js';
import type { EvalMaterializeDataV1, EvalSessionRequest, EvalTarget, SubjectVariantSpec } from '../types.js';
import type { Plan } from '../plan/index.js';

type Platform = EvalTarget['materializationPlatform'];
type Plugins = Extract<SubjectVariantSpec, { kind: 'aw-plugins' }>;
const hash = (x: unknown) =>
  ensure(typeof x === 'string' && /^sha256:[0-9a-f]{64}$/.test(x), 'materialization digest');
const pathField = (x: unknown) => relative(x as string, false);
const anyObject = (x: unknown) => ensure(x && typeof x === 'object' && !Array.isArray(x), 'object');

export function parseMaterialization(
  input: unknown,
  code: number,
  platform: Platform,
  spec: Plugins,
): EvalMaterializeDataV1 {
  shape({
    schemaVersion: (x) => ensure(x === 2, 'AW receipt version'),
    command: one('dev.eval.materialize'),
    status: one('success', 'blocked', 'failed'),
    data: (x) => x === null || anyObject(x),
    diagnostics: list((x) => {
      anyObject(x);
      const d = x as Record<string, unknown>;
      string(d.code);
      string(d.message);
      one('info', 'warning', 'error')(d.severity);
    }),
    nextActions: list(anyObject),
  })(input);
  const { data, status, diagnostics } = input as {
    data: EvalMaterializeDataV1;
    status: string;
    diagnostics: { code: string; severity: string; message: string }[];
  };
  if (code || status !== 'success') {
    const issue = diagnostics.find((d) => d.severity === 'error');
    throw new EvalError(issue?.code ?? 'materializationFailed', issue?.message, code || 1);
  }
  ensure(!diagnostics.some((d) => d.severity === 'error'), 'materialization diagnostics');
  shape({
    dataSchemaVersion: one('aw.eval-materialize.v1'),
    platform: one(platform),
    scope: one(spec.scope ?? 'project'),
    runtimeMode: one(spec.runtimeMode ?? 'static'),
    materializationDigest: hash,
    workspaceTemplateDir: string,
    resolvedPlugins: list(
      shape({ pluginName: string, version: string, sourceDigest: hash, configDigest: hash }),
      1,
    ),
    materializedSkills: list(
      shape({ skillName: string, pluginName: string, relativePath: pathField, digest: hash }),
    ),
    ablatedSkills: list(
      shape({ skillName: string, verifiedAbsentFromAllProjections: (v) => ensure(v === true, 'ablation') }),
    ),
    ...(spec.runtimeMode === 'executable-aw-home'
      ? {
          executableAwHomeTemplate: shape({
            awHomeTemplateDir: string,
            sourceId: string,
            commandSelectors: list(string, 1),
            requiresAwOnPath: bool,
          }),
        }
      : {}),
  })(data);
  ensure(
    Object.keys(spec.plugins).every((name) => data.resolvedPlugins.some((p) => p.pluginName === name)),
    'plugin closure',
  );
  const excluded = spec.ablateSkills ?? [];
  if (
    data.ablatedSkills.length !== excluded.length ||
    excluded.some(
      (name) =>
        !data.ablatedSkills.some((a) => a.skillName === name) ||
        data.materializedSkills.some((s) => s.skillName === name),
    )
  ) {
    throw new EvalError('ablationVerificationFailed');
  }
  return data;
}

async function invokeAw(spec: Plugins, platform: Platform, out: string, runDir: string, signal?: AbortSignal) {
  const temp = await sandbox(runDir);
  return withCleanup(temp.dispose, async () => {
    // Temporary plugin package roots must never join the caller's pnpm workspace.
    await fs.writeFile(
      path.join(temp.home, 'pnpm-workspace.yaml'),
      'packages: ["**"]\nsharedWorkspaceLockfile: false\nrecursiveInstall: false\n',
    );
    const config = path.join(temp.root, 'config.json');
    await save(config, spec.plugins);
    const aw = process.env.AW_BIN || 'aw';
    const command = /\.[cm]?js$/i.test(aw) ? [process.execPath, path.resolve(aw)] : [aw];
    const result = await execute(
      [
        ...command,
        'dev',
        'eval',
        'materialize',
        '--platform',
        platform,
        '--scope',
        spec.scope!,
        '--plugins',
        Object.keys(spec.plugins).join(','),
        '--config',
        config,
        '--runtime-mode',
        spec.runtimeMode!,
        ...(spec.ablateSkills ?? []).flatMap((name) => ['--ablate-skill', name]),
        '--workspace-root',
        spec.workspaceRoot!,
        '--out',
        out,
        '--json',
      ],
      { cwd: temp.cwd, env: temp.env, signal },
      120000,
      { allowDetachedChildren: true },
    );
    const data = parseMaterialization(JSON.parse(result.stdout), result.exitCode!, platform, spec);
    ensure(data.workspaceTemplateDir === (await safePath(out, 'workspace')), 'workspace template root');
    for (const skill of data.materializedSkills) {
      await fs.access(await safePath(data.workspaceTemplateDir, skill.relativePath + '/SKILL.md'));
    }
    if (data.executableAwHomeTemplate) {
      ensure(
        data.executableAwHomeTemplate.awHomeTemplateDir === (await safePath(out, 'aw-home')),
        'AW home template root',
      );
    }
    // The enclosing preparation directory will move atomically.
    return {
      ...data,
      workspaceTemplateDir: 'workspace',
      ...(data.executableAwHomeTemplate
        ? { executableAwHomeTemplate: { ...data.executableAwHomeTemplate, awHomeTemplateDir: 'aw-home' } }
        : {}),
    };
  });
}

async function readCodexRules(root: string) {
  const dir = await safePath(root, '.aw-codex-rules');
  const names = await readDirectoryNames(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const rules = [];
  for (const name of names.sort()) {
    if (name.endsWith('.rules')) rules.push({ name, content: await fs.readFile(await safePath(dir, name), 'utf8') });
  }
  return rules;
}

export interface Subject {
  path: string;
  materializationDigest: string;
  skills: string[];
  executable: boolean;
  claude?: boolean;
  instructions?: string;
  codexRules?: EvalSessionRequest['codexRules'];
}

export async function materialize(stage: string, runDir: string, plan: Plan, signal?: AbortSignal) {
  const subjects = new Map<string, Subject>();
  const templates = new Map<string, Subject>();
  for (const cell of plan.cells) {
    const spec = plan.variants.find((v) => v.id === cell.variant)!.subject;
    const platform = plan.targets.find((t) => t.id === cell.target)!.materializationPlatform;
    const scope = spec.kind === 'aw-plugins' ? spec.scope! : 'project';
    const key = 'subjects/' + cell.variant + '/' + platform + '-' + scope;
    const out = path.join(stage, key);
    if (!templates.has(key)) {
      let template: Subject;
      if (spec.kind === 'aw-plugins') {
        const receipt = await invokeAw(spec, platform, out, runDir, signal);
        await save(path.join(out, 'materialization.json'), receipt);
        const instructions = spec.runtimeMode === 'offline-export' ? undefined :
          await fs.readFile(await safePath(out, '.aw-instructions.md'), 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
        const codexRules = platform === 'codex' && spec.runtimeMode !== 'offline-export' ? await readCodexRules(out) : [];
        template = {
          path: key,
          ...(instructions ? { instructions } : {}),
          ...(codexRules.length ? { codexRules } : {}),
          materializationDigest: receipt.materializationDigest,
          skills: receipt.materializedSkills.map((s) => s.relativePath),
          executable: !!receipt.executableAwHomeTemplate,
        };
      } else {
        const work = path.join(out, 'workspace');
        await fs.mkdir(work, { recursive: true });
        const skills: string[] = [];
        if (spec.kind === 'skill-dirs')
          for (const src of spec.dirs) {
            const name = segment(path.basename(src));
            const dir = '.agents/skills/' + name;
            ensure(!skills.some((d) => d.toLowerCase() === dir.toLowerCase()), 'duplicate skill');
            await fs.access(await safePath(src, 'SKILL.md'));
            await copyTree(src, path.join(work, dir));
            skills.push(dir);
          }
        template = {
          path: key,
          materializationDigest: await computeCanonicalDirectoryDigest(work),
          skills,
          executable: false,
        };
      }
      templates.set(key, template);
    }
    subjects.set(cell.id, {
      ...templates.get(key)!,
      claude: plan.targets.find((t) => t.id === cell.target)!.agent.driver === 'claude',
    });
  }
  return subjects;
}
