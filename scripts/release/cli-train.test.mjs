import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { captureCommand, CLI_RELEASE_PACKAGES } from './common.mjs';
import { assertPublishedCliArtifactsMatch } from './cli-git-tag.mjs';
import { prepareLocalRelease, publishPreparedRelease } from './prepared-release.mjs';

async function createCliTrainFixture(t, { onPut, loglevel = 'notice', authToken = 'npm_fixture_secret_token_98765' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-cli-train-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const published = new Map();
  const events = [];
  const putRequests = [];
  let registryUrl;
  const server = http.createServer(async (request, response) => {
    try {
      const route = decodeURIComponent(request.url.split('?')[0]);
      const packageName = route.slice(1);
      if (request.method === 'PUT') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const document = JSON.parse(body);
        const version = Object.keys(document.versions)[0];
        const attachment = Object.values(document._attachments)[0];
        const metadata = document.versions[version];
        metadata.dist.tarball = `${registryUrl}archives/${encodeURIComponent(metadata.name)}.tgz`;
        const bytes = Buffer.from(attachment.data, 'base64');
        putRequests.push({ name: metadata.name, version });
        if (onPut) {
          const outcome = await onPut({
            name: metadata.name,
            version,
            metadata,
            bytes,
            callNumber: putRequests.length,
            published,
            events,
          });
          if (outcome) {
            response.writeHead(outcome.status, { 'content-type': 'application/json' }).end(JSON.stringify(outcome.body));
            return;
          }
        }
        published.set(metadata.name, { metadata, bytes });
        events.push(metadata.name);
        response.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }
      if (route.startsWith('/archives/')) {
        const name = route.slice('/archives/'.length, -4);
        const entry = published.get(name);
        if (entry) { response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(entry.bytes); return; }
      }
      const name = [...published.keys()].find((entry) => packageName === entry || packageName.startsWith(`${entry}/`));
      if (name) {
        const metadata = published.get(name).metadata;
        const value = packageName === name
          ? { name, 'dist-tags': { latest: metadata.version }, versions: { [metadata.version]: metadata } }
          : metadata;
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
    } catch (error) { response.writeHead(500).end(error.message); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  registryUrl = `http://127.0.0.1:${server.address().port}/`;
  const userConfig = path.join(root, '.npmrc');
  await fs.writeFile(userConfig, `//127.0.0.1:${server.address().port}/:_authToken=${authToken}\n`);
  const env = { ...process.env };
  delete env.NPM_CONFIG_LOGLEVEL;
  delete env.npm_config_loglevel;
  delete env.NPM_CONFIG_DRY_RUN;
  delete env.npm_config_dry_run;
  delete env.NPM_CONFIG_FETCH_RETRIES;
  delete env.npm_config_fetch_retries;
  Object.assign(env, {
    NPM_CONFIG_USERCONFIG: userConfig,
    npm_config_cache: path.join(root, 'npm-cache'),
    npm_config_loglevel: loglevel,
    npm_config_fetch_retries: '0',
  });
  const version = '1.2.3';
  const snapshot = { generationId: 'fixture', inputDigest: 'a'.repeat(64), outputDigest: 'b'.repeat(64), cliPackageDigest: 'c'.repeat(64) };
  const metadata = CLI_RELEASE_PACKAGES.map((entry, index) => ({
    name: entry.name, version,
    ...(index < 2 ? { os: ['win32'], cpu: [['x64', 'arm64'][index]] } : {}),
    ...(index >= 3 ? { optionalDependencies: Object.fromEntries(CLI_RELEASE_PACKAGES.slice(0, 2).map((item) => [item.name, version])) } : {}),
    ...(index >= 3 ? { dependencies: { '@lesliechan721/aw-plugin-core': version, ...(index === 4 ? { '@lesliechan721/agent-skill-eval': version } : {}) } } : {}),
  }));
  const packageRoots = await Promise.all(metadata.map(async (manifest, index) => {
    const packageRoot = path.join(root, `source-${index}`);
    await fs.mkdir(path.join(packageRoot, 'package'), { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(packageRoot, 'package', 'payload.txt'), `fixture-${index}`);
    return packageRoot;
  }));
  Object.assign(snapshot, { evalPackageRoot: packageRoots[3], corePackageRoot: packageRoots[2], cliPackageRoot: packageRoots[4] });
  const pack = (index) => async ({ destination }) => {
    await fs.copyFile(path.join(packageRoots[index], 'package.json'), path.join(packageRoots[index], 'package', 'package.json'));
    const tarball = path.join(destination, `${index}.tgz`);
    await captureCommand('tar', ['-czf', tarball, '-C', packageRoots[index], 'package']);
    return tarball;
  };
  const nativeRoot = path.join(root, 'native-evidence');
  await fs.mkdir(nativeRoot);
  for (const name of ['candidate.json', 'reproducibility.json', 'qualification-x64.json', 'qualification-arm64.json']) await fs.writeFile(path.join(nativeRoot, name), '{}');
  const options = {
    repoRoot: root,
    releaseRoot: path.join(root, '.release'),
    env,
    registryUrl,
    npmCommand: 'npm',
    npmPublishRetryDelaysMs: [10, 20],
    sleep: async () => {},
    axes: { cli: true, catalog: false },
    assertClean: async () => {},
    assertTargetsMatchHead: async () => {},
    readTargets: async () => ({ schemaVersion: 2, cli: version }),
    assertPackageVersions: async () => ({ targetVersion: version }),
    resolveHead: async () => 'd'.repeat(40),
    withSnapshot: async (callback) => callback(snapshot),
    prepareWindowsJobTarballs: async ({ destination }) => ({
      root: nativeRoot,
      tarballPaths: await Promise.all([pack(0)({ destination }), pack(1)({ destination })]),
    }),
    // Fixture evidence proves the recovery wiring. Real Windows qualification is separate.
    assertWindowsJobCandidateEvidence: async () => {},
    packEval: pack(3),
    packCore: pack(2),
    packCli: pack(4),
    assertCliTagAvailable: async () => {},
    publishCliTag: async () => { events.push('tag'); },
    visibilityTimeoutMs: 60_000,
    visibilityRetryMs: 50,
  };
  return { root, env, registryUrl, version, authToken, published, events, putRequests, options };
}

// Test Value Gate: a fresh five-package train must prepare before any registry
// native version exists, then publish once through production runCommand redaction
// and verify saved artifacts for repair.
test('prepares and publishes a fresh five-package train through an isolated registry', { timeout: 120_000 }, async (t) => {
  const { root, published, events, options } = await createCliTrainFixture(t);
  const descriptor = await prepareLocalRelease('stable', options);
  assert.equal(published.size, 0);
  assert.equal(descriptor.npm.packages.length, 5);
  await publishPreparedRelease(options);
  await assertPublishedCliArtifactsMatch(path.join(root, '.release/prepared'), descriptor, options);
  assert.deepEqual(events, [...CLI_RELEASE_PACKAGES.map((entry) => entry.name), 'tag']);
});

// Test Value Gate: real pnpm view --json 404 under silent loglevel must not have
// ERR_PNPM_* corrupted by diagnostic redaction and must be recognized as unpublished.
test('recognizes real pnpm view 404 output under silent loglevel without corrupting ERR_PNPM codes', { timeout: 60_000 }, async (t) => {
  const { root, env, registryUrl, options } = await createCliTrainFixture(t, { loglevel: 'silent' });
  await assert.rejects(
    captureCommand('pnpm', ['view', CLI_RELEASE_PACKAGES[0].name, 'versions', '--json', '--registry', registryUrl], { cwd: root, env }),
    (error) => {
      assert.ok(!error.message.includes('ERR_P<redacted>'), `ERR_PNPM code was corrupted: ${error.message}`);
      return true;
    },
  );
  const descriptor = await prepareLocalRelease('stable', options);
  assert.equal(descriptor.npm.packages.length, 5);
});

// Test Value Gate: real npm publish 401 through production runCommand streaming redaction
// must fail without retrying, preserve English "token <word>" diagnostics, and redact auth tokens.
test('stops immediately on real npm publish 401 without retrying or corrupting English token diagnostics', { timeout: 60_000 }, async (t) => {
  const { authToken, putRequests, options } = await createCliTrainFixture(t, {
    onPut: async () => ({ status: 401, body: { error: 'invalid token provided by client' } }),
  });
  await prepareLocalRelease('stable', options);
  await assert.rejects(
    publishPreparedRelease(options),
    (error) => {
      const causeStderr = error?.cause?.stderr ?? '';
      assert.ok(causeStderr.includes('provided'), `Expected real npm 401 stderr to preserve "provided": ${causeStderr}`);
      assert.ok(!causeStderr.includes(authToken), 'Auth token leaked in cause.stderr');
      assert.ok(!error.message.includes(authToken), 'Auth token leaked in error.message');
      return true;
    },
  );
  assert.equal(putRequests.length, 1);
});

// Test Value Gate: real npm publish 503 through production runCommand must recover both
// when retry uploads a still-missing package and when retry hits duplicate 403 after a late landing.
test('recovers from real npm publish 503 via backoff retry and duplicate-403 tarball verification', { timeout: 120_000 }, async (t) => {
  const { published, events, putRequests, options } = await createCliTrainFixture(t, {
    onPut: async ({ name, version, metadata, bytes, callNumber }) => {
      if (callNumber === 1) return { status: 503, body: { error: 'Service temporarily unavailable' } };
      if (callNumber === 3) return { status: 503, body: { error: 'Service temporarily unavailable' } };
      if (callNumber === 4) {
        published.set(name, { metadata, bytes });
        events.push(name);
        return { status: 403, body: { error: `You cannot publish over the previously published versions: ${version}.` } };
      }
      return null;
    },
  });
  await prepareLocalRelease('stable', options);
  await publishPreparedRelease(options);
  assert.equal(putRequests.length, 7);
  assert.equal(published.size, 5);
  assert.deepEqual(events, [...CLI_RELEASE_PACKAGES.map((entry) => entry.name), 'tag']);
});

// Test Value Gate: real npm publish default notice preamble (>512 bytes) before a retry 403
// permission/2FA refusal must not truncate away the 403 diagnostic in error.message.
test('preserves real npm publish 403 diagnostics past default npm notice preamble on retry refusal', { timeout: 60_000 }, async (t) => {
  const { authToken, putRequests, options } = await createCliTrainFixture(t, {
    onPut: async ({ callNumber }) => {
      if (callNumber === 1) return { status: 503, body: { error: 'Service Unavailable' } };
      return { status: 403, body: { error: 'Two-factor authentication required for publishing' } };
    },
  });
  await prepareLocalRelease('stable', options);
  await assert.rejects(
    publishPreparedRelease(options),
    (error) => {
      const causeStderr = error?.cause?.stderr ?? '';
      assert.match(causeStderr, /npm notice/iu, `Expected real npm notice preamble in cause.stderr: ${causeStderr}`);
      assert.ok(causeStderr.length > 512, `Expected real npm notice preamble >512 chars, got ${causeStderr.length}`);
      assert.match(error.message, /403|Two-factor/iu, `Expected 403/2FA diagnostic in error.message: ${error.message}`);
      assert.ok(!error.message.includes('npm notice'), `Expected npm notice noise stripped from error.message: ${error.message}`);
      assert.ok(!error.message.includes(authToken), 'Auth token leaked in error.message');
      return true;
    },
  );
  assert.equal(putRequests.length, 2);
});
