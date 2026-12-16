import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { negotiatePi } from '../commands/scripts/adapters/pi-v8.mjs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { guideRuntimeScripts } from './fixtures/guide-runtime-resources.mjs';

const require = createRequire(import.meta.url);
const cases = require.resolve('./fixtures/adapter-permission-cases.mjs');
const packageRoot = fileURLToPath(new URL('./', import.meta.url));
const scripts = guideRuntimeScripts(new URL('./', import.meta.url));

// Test Value Gate: the static cases run against moved installed modules, so
// native permission controls and environment checks cannot use host packages.
test('installed adapter permission modes and environment contracts', async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-adapter-permission-cases-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const movedScripts = path.join(root, 'commands/scripts');
  await fs.cp(scripts, movedScripts, { recursive: true });
  if (process.env.AW_PLUGIN_EVENT !== 'test') {
    const entry = path.join(movedScripts, 'adapters/codex-profile.mjs');
    const bundled = await build({ entryPoints: [path.join(scripts, 'adapters/codex-profile.mjs')], nodePaths: [path.join(packageRoot, 'node_modules')], bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false, logLevel: 'silent', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
    await fs.writeFile(entry, bundled.outputFiles[0].contents);
  }
  // Direct v8 callers bypass planning. Reject unsupported permissions before any executable lookup.
  for (const permissionMode of ['auto', 'full-access']) {
    await assert.rejects(negotiatePi({ request: { permissionMode, args: [], workspace: root }, environment: { PATH: root } }),
      { code: 'permissionModeUnavailable' });
  }
  const movedCases = path.join(root, 'scripts/fixtures/adapter-permission-cases.mjs');
  await fs.mkdir(path.dirname(movedCases), { recursive: true });
  await fs.copyFile(cases, movedCases);
  const child = spawn(process.execPath, ['--test', movedCases], { cwd: root, env: { ...process.env, NODE_PATH: '' }, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 0, output);
});
