import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { assertSafeFileMutationPath, atomicReplaceSafeFile } from '../utils/safe-fs.js';
import { resolveAwHome } from '../utils/state-paths.js';
import { availability, resolveProject } from './fs-browse.js';
import { ApiError, check, only, record, type Fields } from './request.js';
import type { StoredProjectHistoryEntry, UiStateSnapshot, UiStateV1 } from './ui-contract.js';

const limit = 30;

function valid(value: unknown): value is UiStateV1 {
  if (!record(value) || value.schemaVersion !== 1 || typeof value.onboardingDismissed !== 'boolean'
    || !(value.locale === null || value.locale === 'zh-CN' || value.locale === 'en')
    || !Array.isArray(value.recentProjects) || value.recentProjects.length > limit) return false;
  only(value, ['schemaVersion', 'locale', 'onboardingDismissed', 'recentProjects', 'activeProjectRoot']);
  const roots = new Set<string>();
  for (const entry of value.recentProjects) {
    if (!record(entry)) return false;
    only(entry, ['projectRoot', 'label', 'pinned', 'lastOpenedAt', 'addedVia']);
    const { projectRoot, label, pinned, lastOpenedAt, addedVia } = entry;
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || projectRoot.includes('\0')
      || roots.has(projectRoot) || typeof label !== 'string' || !label.trim() || typeof pinned !== 'boolean'
      || typeof lastOpenedAt !== 'string' || !Number.isFinite(Date.parse(lastOpenedAt))
      || !(addedVia === 'cli-cwd' || addedVia === 'browse' || addedVia === 'manual')) return false;
    roots.add(projectRoot);
  }
  return value.activeProjectRoot === null || typeof value.activeProjectRoot === 'string' && roots.has(value.activeProjectRoot);
}

function readState(value: unknown): UiStateV1 | undefined {
  if (record(value) && Object.hasOwn(value, 'lastActiveContext')) {
    if (Object.hasOwn(value, 'activeProjectRoot')) return;
    const ref = value.lastActiveContext;
    if (ref === 'user') value.activeProjectRoot = null;
    else {
      if (!record(ref) || ref.kind !== 'project' || typeof ref.projectRoot !== 'string') return;
      only(ref, ['kind', 'projectRoot']);
      value.activeProjectRoot = ref.projectRoot;
    }
    delete value.lastActiveContext;
  }
  return valid(value) ? value : undefined;
}

function projectLabel(root: string, projects: StoredProjectHistoryEntry[]): string {
  const parts = root.split(path.sep);
  for (let depth = 1; depth < parts.length; depth++) {
    const label = parts.slice(-depth).join(path.sep);
    if (label && !projects.some(p => p.projectRoot !== root && p.projectRoot.endsWith(path.sep + label))) return label;
  }
  return root;
}

function activate(state: UiStateV1, root: string, addedVia: StoredProjectHistoryEntry['addedVia']): void {
  const projects = state.recentProjects;
  const existing = projects.find(p => p.projectRoot === root);
  if (existing) projects.splice(projects.indexOf(existing), 1);
  if (projects.length === limit) {
    const oldest = projects.filter(p => !p.pinned)
      .sort((a, b) => Date.parse(b.lastOpenedAt) - Date.parse(a.lastOpenedAt)).at(-1);
    if (!oldest) throw new ApiError('allProjectsPinned', 409);
    projects.splice(projects.indexOf(oldest), 1);
  }
  projects.unshift({
    projectRoot: root, label: path.basename(root) || root, pinned: false, addedVia,
    ...existing, lastOpenedAt: new Date().toISOString(),
  });
  state.activeProjectRoot = root;
}

export async function openUiState(cwd: string, env: NodeJS.ProcessEnv) {
  const allowedRoot = resolveAwHome(env);
  const file = { allowedRoot, filePath: path.join(allowedRoot, 'ui-state.json'), label: 'UI state' };
  let current: UiStateV1 = { schemaVersion: 1, locale: null, onboardingDismissed: false, recentProjects: [], activeProjectRoot: null };
  let warning: string | undefined;
  try {
    await assertSafeFileMutationPath(file);
    const loaded: unknown = JSON.parse(await readFile(file.filePath, 'utf8'));
    current = readState(loaded) ?? current;
    if (current.activeProjectRoot && await availability(current.activeProjectRoot) !== 'ready') current.activeProjectRoot = null;
  } catch { /* Weak preferences must never prevent startup. */ }

  async function save(state: UiStateV1): Promise<void> {
    warning = undefined;
    try {
      await atomicReplaceSafeFile({ ...file, content: JSON.stringify(state, null, 2) + '\n', mode: 0o600 });
    } catch { warning = 'uiStateNotSaved'; }
    current = state;
  }

  try {
    const root = await resolveProject(cwd, cwd);
    if (current.activeProjectRoot !== null || !current.recentProjects.some(project => project.projectRoot === root)) {
      activate(current, root, 'cli-cwd');
      await save(current);
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === 'allProjectsPinned') warning = error.code;
  }

  async function snapshot(): Promise<UiStateSnapshot> {
    const uiState = current;
    const projects = await Promise.all(uiState.recentProjects.map(async entry => ({
      ...entry, label: projectLabel(entry.projectRoot, uiState.recentProjects), availability: await availability(entry.projectRoot),
    })));
    const activeProjectRoot = projects.find(p => p.projectRoot === uiState.activeProjectRoot && p.availability === 'ready')?.projectRoot ?? null;
    return { uiState: { ...uiState, activeProjectRoot }, projects, activeProjectRoot, warning };
  }

  async function update(method: string, pathname: string, body: Fields) {
    const state = structuredClone(current);
    if (method === 'PATCH' && pathname === '/api/ui-state') {
      only(body, ['locale', 'onboardingDismissed', 'activeProjectRoot']);
      Object.assign(state, body);
      check(valid(state));
      if (body.activeProjectRoot !== undefined && state.activeProjectRoot !== null) {
        if (await availability(state.activeProjectRoot) !== 'ready') throw new ApiError('projectRootUnavailable');
        activate(state, state.activeProjectRoot, 'manual');
      }
    } else if (method === 'POST' && pathname === '/api/projects/resolve') {
      only(body, ['path', 'addedVia']);
      const via = body.addedVia === undefined ? 'manual' : body.addedVia;
      check(via === 'browse' || via === 'manual');
      activate(state, await resolveProject(body.path, cwd), via);
    } else {
      const match = /^\/api\/projects\/([^/]+)$/u.exec(pathname);
      if (!match || (method !== 'PATCH' && method !== 'DELETE')) throw new ApiError('notFound', 404);
      const root = decodeURIComponent(match[1]!);
      const entry = state.recentProjects.find(p => p.projectRoot === root);
      if (!entry) throw new ApiError('projectNotFound', 404);
      if (method === 'DELETE') {
        state.recentProjects = state.recentProjects.filter(p => p !== entry);
        if (state.activeProjectRoot === root) state.activeProjectRoot = null;
      } else {
        only(body, ['pinned']);
        check(typeof body.pinned === 'boolean');
        entry.pinned = body.pinned;
      }
    }
    await save(state);
    return snapshot();
  }
  return { snapshot, update };
}
