import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { createOrdinaryTempDir } from '@lesliechan721/aw-plugin-core/fs-entries';

import type { Scope } from '../types.js';
import {
  canonicalizePathThroughExistingAncestor,
  createProjectLocationKey, ensureRegularDirectoryPath, getClaudeHome, getCodexHome,
  readEnvironmentValue, realpathNative, resolveAbsoluteAwHome, resolveRequiredCanonicalRepoRoot, resolveUserHome,
} from '../utils/state-paths.js';
import { assertTestWritablePath } from '../utils/test-path-fence.js';

export interface ScopeContext {
  scope: Scope;
  callerCwd: string;
  executionCwd: string;
  projectRoot?: string;
  projectKey?: string;
  configProfile: 'user' | 'project';
  generationRoot: string;
  awHome: string;
  targetHomes: {
    home: string;
    codex: string;
    claude: string;
    xdgState: string;
  };
  env: NodeJS.ProcessEnv;
  dispose(): Promise<void>;
}

export interface ScopeContextOptions {
  scope: Scope;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  readOnly?: boolean;
  /** Preview-only generation root under $AW_HOME/tmp, removed on dispose(). */
  ephemeralGeneration?: boolean;
}

function absolutePath(value: string, label: string): string {
  if (!path.isAbsolute(value) || (process.platform === 'win32' && /^[/\\](?![/\\])/u.test(value))) {
    throw new Error(`scopeEnvironmentAmbiguous: ${label} must be absolute.`);
  }
  return path.resolve(value);
}

async function canonicalPath(value: string, label: string): Promise<string> {
  return canonicalizePathThroughExistingAncestor(absolutePath(value, label));
}

export async function assertNeutralAncestorChain(candidate: string, grokUserHome?: string): Promise<string> {
  const canonical = await canonicalPath(candidate, 'neutral cwd');
  let current = canonical;
  while (true) {
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new Error(`userNeutralCwdUnsafe: non-directory ancestor ${current}`);
    }
    if (stat) {
      // These markers can change backend configuration through upward discovery.
      const globalDirs = ['.codex', '.claude', ...(grokUserHome ? ['.grok', '.agents'] : [])];
      const globalFiles = ['AGENTS.md', 'CLAUDE.md', ...(grokUserHome ? ['GROK.md'] : [])];
      const markers = ['.git', '.agent-workflows', '.aw-workspace.json', 'pnpm-workspace.yaml', ...globalDirs, ...globalFiles,
        ...(grokUserHome && current === canonical ? ['.mcp.json'] : [])];
      const markerStats = await Promise.all(markers.map((marker) =>
        fs.lstat(path.join(current, marker)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        })));
      const markerIndex = markerStats.findIndex((markerStat, index) => {
        if (!markerStat) return false;
        // Grok reads ordinary global configuration at HOME from every cwd.
        // Project markers, links and configuration at any other ancestor still block it.
        const name = markers[index]!;
        return current !== grokUserHome || !(globalDirs.includes(name) && markerStat.isDirectory()
          || globalFiles.includes(name) && markerStat.isFile());
      });
      if (markerIndex !== -1) throw new Error(`userNeutralCwdUnsafe: ancestor marker ${path.join(current, markers[markerIndex]!)}`);
    }
    const parent = path.dirname(current);
    if (parent === current) return canonical;
    current = parent;
  }
}

/** Read-only callers only borrow an existing validated directory. */
export async function grokUserWorkspace(env: NodeJS.ProcessEnv, create = false): Promise<string | undefined> {
  const [awHome, userHome] = await Promise.all([
    canonicalPath(resolveAbsoluteAwHome(env), 'AW_HOME'), canonicalPath(resolveUserHome(env), 'user home'),
  ]);
  const workspace = path.join(awHome, 'runtime', 'user');
  try {
    if (!create && await realpathNative(workspace) !== workspace) return undefined;
    if (await assertNeutralAncestorChain(workspace, userHome) !== workspace) return undefined;
    if (create) {
      assertTestWritablePath(workspace, 'Grok User neutral cwd', '用隔离 AW_HOME 登记可写路径。');
      await ensureRegularDirectoryPath(workspace, 'Grok User neutral cwd');
    }
    return await realpathNative(workspace) === workspace ? workspace : undefined;
  } catch {
    return undefined;
  }
}

export async function createSafeNeutralCwd(env: NodeJS.ProcessEnv, forGrok = false): Promise<{
  executionCwd: string;
  dispose(): Promise<void>;
}> {
  const grokUserHome = forGrok ? await canonicalPath(resolveUserHome(env), 'user home') : undefined;
  const systemRoot = process.platform === 'win32'
    ? readEnvironmentValue(env, 'SystemRoot') || readEnvironmentValue(env, 'windir')
    : undefined;
  const candidates = [readEnvironmentValue(env, 'TMPDIR'), readEnvironmentValue(env, 'TEMP'),
    readEnvironmentValue(env, 'TMP'), os.tmpdir(), systemRoot ? path.join(systemRoot, 'temp') : undefined, '/tmp']
    .filter((value): value is string => Boolean(value));
  let lastError: unknown;
  for (const candidate of new Set(candidates)) {
    try {
      const parent = await assertNeutralAncestorChain(candidate, grokUserHome);
      assertTestWritablePath(parent, 'neutral temporary root', '用隔离临时目录登记可写路径。');
      const executionCwd = await createOrdinaryTempDir(parent, 'aw-user-neutral-');
      const created = await fs.lstat(executionCwd);
      try {
        await assertNeutralAncestorChain(executionCwd, grokUserHome);
      } catch (error) {
        await fs.remove(executionCwd);
        throw error;
      }
      return {
        executionCwd,
        dispose: async () => {
          const stat = await fs.lstat(executionCwd).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (stat?.isDirectory() && !stat.isSymbolicLink()
            && stat.dev === created.dev && stat.ino === created.ino) {
            await fs.remove(executionCwd);
          }
        },
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`userNeutralCwdUnavailable: No safe neutral directory. ${String(lastError)}`);
}

export async function createScopeContext(options: ScopeContextOptions): Promise<ScopeContext> {
  const env = Object.freeze({ ...(options.env ?? process.env) });
  const paths = [
    [options.cwd, 'caller cwd'],
    [resolveAbsoluteAwHome(env), 'AW_HOME'],
    [resolveUserHome(env), 'user home'],
    [getCodexHome(env), 'Codex home'],
    [getClaudeHome(env), 'Claude home'],
  ] as const;
  const [callerCwd, awHome, home, codex, claude] = await Promise.all(
    paths.map(([value, label]) => canonicalPath(value, label)));
  const xdgState = await canonicalPath(readEnvironmentValue(env, 'XDG_STATE_HOME')
    || path.join(home, '.local', 'state'), 'XDG_STATE_HOME');
  const targetHomes = Object.freeze({ home, codex, claude, xdgState });
  const distinctTargets = [awHome, codex, claude, xdgState];
  if (new Set(distinctTargets).size !== distinctTargets.length || awHome === home) {
    throw new Error('scopeEnvironmentConflict: configured state or target homes alias.');
  }
  let ephemeralGenerationRoot: string | undefined;
  let disposeEphemeralGeneration = async (): Promise<void> => undefined;
  if (options.ephemeralGeneration) {
    const tmpRoot = path.join(awHome, 'tmp');
    assertTestWritablePath(tmpRoot, 'portable preview temp root', '用隔离 AW_HOME 登记可写路径。');
    await ensureRegularDirectoryPath(tmpRoot, 'portable preview temp root');
    const tempDir = await createOrdinaryTempDir(tmpRoot, 'aw-portable-preview-');
    const created = await fs.lstat(tempDir);
    ephemeralGenerationRoot = tempDir;
    disposeEphemeralGeneration = async () => {
      const stat = await fs.lstat(tempDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (stat?.isDirectory() && !stat.isSymbolicLink()
        && stat.dev === created.dev && stat.ino === created.ino) {
        await fs.remove(tempDir);
      }
    };
  }
  try {
    if (options.scope === 'project') {
      const projectRoot = await resolveRequiredCanonicalRepoRoot(callerCwd);
      const projectKey = createProjectLocationKey(projectRoot);
      return {
        scope: 'project', callerCwd, executionCwd: projectRoot, projectRoot, projectKey,
        configProfile: 'project',
        generationRoot: ephemeralGenerationRoot ?? path.join(projectRoot, '.agent-workflows', '.local', 'portable'),
        awHome, targetHomes, env, dispose: disposeEphemeralGeneration,
      };
    }
    const persistentCwd = path.join(awHome, 'runtime', 'user');
    if (!options.readOnly) {
      try {
        await assertNeutralAncestorChain(persistentCwd);
        assertTestWritablePath(persistentCwd, 'user neutral cwd', '用隔离 AW_HOME 登记可写路径。');
        await ensureRegularDirectoryPath(persistentCwd, 'User neutral cwd');
        const executionCwd = await assertNeutralAncestorChain(persistentCwd);
        return {
          scope: 'user', callerCwd, executionCwd, configProfile: 'user',
          generationRoot: ephemeralGenerationRoot ?? path.join(awHome, 'portable', 'user'),
          awHome, targetHomes, env, dispose: disposeEphemeralGeneration,
        };
      } catch {
        // A poisoned AW_HOME requires an operation-owned neutral directory.
      }
    }
    const temporary = await createSafeNeutralCwd(env);
    return {
      scope: 'user', callerCwd, executionCwd: temporary.executionCwd,
      configProfile: 'user', generationRoot: ephemeralGenerationRoot ?? path.join(awHome, 'portable', 'user'),
      awHome, targetHomes, env,
      dispose: async () => {
        try { await temporary.dispose(); }
        finally { await disposeEphemeralGeneration(); }
      },
    };
  } catch (error) {
    await disposeEphemeralGeneration();
    throw error;
  }
}

export async function withScopeContext<T>(
  options: ScopeContextOptions, action: (context: ScopeContext) => Promise<T>,
): Promise<T> {
  const context = await createScopeContext(options);
  try { return await action(context); } finally { await context.dispose(); }
}
