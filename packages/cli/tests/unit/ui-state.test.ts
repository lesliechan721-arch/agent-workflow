import * as fs from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

import { openUiState } from '../../src/ui/ui-state-store.js';

it('opens with empty preferences on damage and never follows a symlink when saving', async () => {
  const file = path.join(process.env.AW_HOME!, 'ui-state.json');
  const open = () => openUiState(process.cwd(), process.env);
  await fs.mkdir(process.env.AW_HOME!, { recursive: true });
  const initial = (await (await open()).snapshot()).uiState;
  for (const raw of ['{', JSON.stringify({ ...initial, locale: 'en', schemaVersion: 2 }),
    JSON.stringify({ ...initial, locale: 'en', recentProjects: [{}] })]) {
    await fs.writeFile(file, raw);
    expect((await (await open()).snapshot()).uiState).toEqual(initial);
  }
  if (process.platform === 'win32') return;
  const target = path.resolve('other.json');
  const original = JSON.stringify({ ...initial, locale: 'en' });
  await fs.writeFile(target, original);
  await fs.unlink(file);
  await fs.symlink(target, file);
  const state = await open();
  expect((await state.snapshot()).uiState).toEqual(initial);
  expect(await state.update('PATCH', '/api/ui-state', { locale: 'zh-CN' })).toMatchObject({ warning: 'uiStateNotSaved' });
  expect(await fs.readFile(target, 'utf8')).toBe(original);
  expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
});

it('evicts only the oldest unpinned project and preserves a fully pinned history on disk', async () => {
  const roots = Array.from({ length: 32 }, (_, i) => path.resolve('repo-' + i));
  await Promise.all(roots.map(root => fs.mkdir(path.join(root, '.git'), { recursive: true })));
  const open = () => openUiState(process.cwd(), process.env);
  const state = await open();
  const add = (root: string) => state.update('POST', '/api/projects/resolve', { path: root });
  const pin = (root: string) => state.update('PATCH', '/api/projects/' + encodeURIComponent(root), { pinned: true });
  await add(roots[0]!);
  await pin(roots[0]!);
  for (const root of roots.slice(1, 31)) await add(root);
  const entries = (await state.snapshot()).projects;
  expect(entries).toHaveLength(30);
  expect(entries.map(e => e.projectRoot)).not.toContain(roots[1]);
  for (const entry of entries) await pin(entry.projectRoot);
  await expect(add(roots[31]!)).rejects.toMatchObject({ code: 'allProjectsPinned' });
  const loaded = (await (await open()).snapshot()).projects;
  expect(loaded.map(e => e.projectRoot)).toEqual(entries.map(e => e.projectRoot));
  expect(loaded.every(e => e.pinned)).toBe(true);
});

it('uses the shortest distinct parent suffix for matching repo names and retains missing history', async () => {
  const state = await openUiState(process.cwd(), process.env);
  for (const parts of [['alpha', 'work'], ['beta', 'work'], ['other']]) {
    const root = path.resolve(...parts, 'demo');
    await fs.mkdir(path.join(root, '.git'), { recursive: true });
    await state.update('POST', '/api/projects/resolve', { path: root });
  }
  await fs.rename(path.resolve('other'), path.resolve('moved'));
  const { projects } = await state.snapshot();
  expect(projects.map(entry => entry.label)).toEqual([
    path.join('other', 'demo'), path.join('beta', 'work', 'demo'), path.join('alpha', 'work', 'demo'),
  ]);
  expect(projects[0]?.availability).toBe('missing');
});

it('migrates old active projects only while usable and persists a cleared selection', async () => {
  const root = path.resolve('demo');
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  const open = () => openUiState(process.cwd(), process.env);
  const file = path.join(process.env.AW_HOME!, 'ui-state.json');
  const added = await (await open()).update('POST', '/api/projects/resolve', { path: root });
  const legacy = { ...added.uiState, locale: 'en', activeProjectRoot: undefined };
  const project = { kind: 'project', projectRoot: root };
  for (const ref of ['user', project]) {
    await fs.writeFile(file, JSON.stringify({ ...legacy, lastActiveContext: ref }));
    const state = await open();
    const activeProjectRoot = ref === 'user' ? null : root;
    expect(await state.snapshot()).toMatchObject({ activeProjectRoot, uiState: { locale: 'en', activeProjectRoot } });
    await state.update('PATCH', '/api/ui-state', { activeProjectRoot: null });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).not.toHaveProperty('lastActiveContext');
    expect(await (await open()).snapshot()).toMatchObject({ activeProjectRoot: null, projects: [{ projectRoot: root }] });
  }
  await fs.writeFile(file, JSON.stringify({ ...legacy, lastActiveContext: project }));
  await fs.rmdir(path.join(root, '.git'));
  expect(await (await open()).snapshot()).toMatchObject({ activeProjectRoot: null, uiState: { activeProjectRoot: null },
    projects: [{ projectRoot: root, availability: 'notRepository' }] });
});
