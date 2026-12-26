import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import { createCommandExecutionContext } from '../../src/commands/runtime.js';
import type { NormalizedPluginManifest } from '../../src/types.js';
import {
  preflightRequiredPluginConfigs,
  writePluginConfigStore,
} from '../../src/utils/plugin-config.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation, registerCurrentTestWritableStateRoot } from '../setup/test-isolation.js';

const tempDirs: string[] = [];
const sourceIdentity = `sha256:${'a'.repeat(64)}`;
const logicalIdentity = 'catalog.example/config-recovery';

function manifest(fields: NonNullable<NormalizedPluginManifest['config']>['fields']): NormalizedPluginManifest {
  return {
    schemaVersion: 3,
    name: 'demo',
    version: '1.0.0',
    description: 'Config recovery fixture.',
    marketplace: {
      category: 'test',
      strict: true,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    },
    config: { fields },
  };
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-config-recovery-'));
  tempDirs.push(root);
  registerCurrentTestWritableStateRoot(root);
  const cwd = path.join(root, 'project');
  const env = { AW_HOME: path.join(root, 'aw-home') };
  await fs.ensureDir(cwd);
  return { cwd, env };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe('config recovery commands', () => {
  it('uses stdin for secrets and the same explicit project definition context for normal fields', async () => {
    const { cwd, env } = await fixture();
    const pluginManifest = manifest({
      token: { type: 'string', required: true, sensitive: true },
      mode: { type: 'string', required: true },
    });

    const error = await preflightRequiredPluginConfigs({
      targets: [{
        sourceId: 'team', sourceIdentity, logicalIdentity, manifest: pluginManifest,
      }],
      cwd,
      defaultScope: 'project',
      context: createCommandExecutionContext({ cwd, env }),
    }).catch((failure: unknown) => failure as Error);

    expect(error.message).toContain(
      'aw plugin config set team/demo token --context project --value-stdin',
    );
    expect(error.message).toContain(
      "aw plugin config set team/demo mode --context project --value-json '<json>'",
    );
    expect(error.message).not.toContain('--scope');
    expect(error.message).not.toContain('token --context project --value-json');
    expect(error.message).not.toContain('token --context project --preset');
  });

  it('uses stdin for an invalid sensitive override without exposing its saved value', async () => {
    const { cwd, env } = await fixture();
    const pluginManifest = manifest({
      token: {
        type: 'string', required: true, sensitive: true,
        validation: { minLength: 5 },
      },
    });
    await writePluginConfigStore({
      sourceId: 'team', sourceIdentity, logicalIdentity,
      pluginName: 'demo', scope: 'user', cwd, env,
      values: { token: 'abc' },
    });

    const error = await preflightRequiredPluginConfigs({
      targets: [{
        sourceId: 'team', sourceIdentity, logicalIdentity, manifest: pluginManifest,
      }],
      cwd,
      defaultScope: 'project',
      context: createCommandExecutionContext({ cwd, env }),
    }).catch((failure: unknown) => failure as Error);

    expect(error.message).toContain(
      'aw plugin config set team/demo token --context project --value-stdin',
    );
    expect(error.message).not.toContain('abc');
    expect(error.message).not.toContain('--value-json');
    expect(error.message).not.toContain('--preset');
  });
});

it('recovers the project and user files independently and preserves the plugin configuration store', async () => {
  const { layout, env } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await fs.ensureDir(path.join(cwd, '.git'));
  const user = path.join(env.CODEX_HOME!, 'config.toml');
  const project = path.join(cwd, '.codex/config.toml');
  const store = path.join(env.AW_HOME!, 'plugin-config/team/demo/config.json');
  await fs.outputFile(store, 'personal-settings');
  await fs.outputFile(user, 'invalid[');
  await fs.outputFile(project, 'broken[');
  for (const [scope, file] of [['project', project], ['user', user]] as const) {
    const result = await runCliEntry(['target', 'recover-config', 'codex', '--scope', scope, '--yes', '--json'], { cwd, env });
    expect(result.exitCode).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt.data.confirmation.effects[0].impact).toBe(scope === 'project' ? 'selected-scope' : 'user-wide');
    expect(await fs.readFile(receipt.data.backupPath, 'utf8')).toBe(scope === 'project' ? 'broken[' : 'invalid[');
    expect(await fs.pathExists(file)).toBe(false);
    if (scope === 'project') expect(await fs.readFile(user, 'utf8')).toBe('invalid[');
    else expect(receipt.nextActions[0].argv).toEqual(['aw', 'plugin', 'sync', '--context', 'user', '--target', 'codex']);
  }
  expect(await fs.readFile(store, 'utf8')).toBe('personal-settings');
});
