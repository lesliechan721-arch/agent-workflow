import { createHash } from 'node:crypto';
import { cpSync, lstatSync } from 'node:fs';
import path from 'node:path';

import fs from 'fs-extra';
import { afterAll, beforeAll } from 'vitest';

import { createIsolatedTestEnv, type IsolatedTestEnvironment } from './test-isolation.js';
import { registerCurrentTestReadonlyFixtureRoot } from '../setup/test-isolation.js';

// Only the builder sees the template path. Consumers receive independent files, never links.
export function useFixtureTemplate(build: (root: string, env: NodeJS.ProcessEnv) => Promise<void>) {
  let template: IsolatedTestEnvironment;
  beforeAll(async () => {
    template = await createIsolatedTestEnv();
    await build(template.layout.fixtureCwd, template.env);
  });
  afterAll(async () => {
    await template?.cleanup();
  });
  return (destination: string): void => {
    const root = registerCurrentTestReadonlyFixtureRoot(template.layout.fixtureCwd, 'fixture template');
    if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
      throw Object.assign(new Error(`Fixture template destination already exists: ${destination}`), { code: 'EEXIST' });
    }
    cpSync(root, destination, { recursive: true, force: false, errorOnExist: true });
  };
}

export function useCatalogTemplate(build: (root: string) => Promise<void>) {
  const copy = useFixtureTemplate(build);
  return async (destination: string): Promise<void> => {
    copy(destination);
    // Match writeCatalogFixtureManifest so a later rebuild retains the case's source identity.
    const root = path.resolve(destination);
    await fs.writeJson(path.join(root, '.aw-generated.json'), {
      schemaVersion: 1, kind: 'catalog',
      workspaceIdentity: 'fixture:' + createHash('sha256').update(root).digest('hex'),
      sourceIdentity: 'sha256:' + createHash('sha256').update('source:' + root).digest('hex'),
    }, { spaces: 2 });
  };
}
