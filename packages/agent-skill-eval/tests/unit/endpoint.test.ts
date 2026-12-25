import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getDriver, resolveEffectiveEndpoint } from '../../src/index.js';
import { temp, write } from './run-helpers.js';

it('reports only the selected Codex provider and URL authority, with no login material', async () => {
  const dir = await temp();
  const host = { CODEX_HOME: dir };
  const agent = { driver: 'codex' } as const;
  await write(dir, 'auth.json', { auth_mode: 'chatgpt', tokens: { access_token: 'private-login' } });
  await fs.writeFile(path.join(dir, 'config.toml'), [
    'model_provider = "gateway"', 'openai_base_url = "https://unused.invalid"',
    '[model_providers.gateway]', 'base_url = "https://user:pass@api.example.org:8443/v1/private?key=hidden#secret"',
  ].join('\n'));
  expect(await resolveEffectiveEndpoint(agent, host)).toEqual({
    provider: 'gateway', channel: 'oauth', baseUrlHost: 'https://api.example.org:8443',
  });
  await write(dir, 'auth.json', { OPENAI_API_KEY: 'private-key' });
  await fs.writeFile(path.join(dir, 'config.toml'), 'openai_base_url = "https://direct.invalid/v1"');
  expect(await resolveEffectiveEndpoint(agent, host)).toEqual({
    provider: 'openai', channel: 'api-key', baseUrlHost: 'https://direct.invalid',
  });
  await fs.writeFile(path.join(dir, 'config.toml'), 'model_provider = "sk-private"');
  expect(await resolveEffectiveEndpoint(agent, host)).toEqual({
    provider: null, channel: 'api-key', baseUrlHost: null,
  });
});

it('classifies local proxies before credentials and discards invalid URLs', async () => {
  for (const hostname of ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0', 'example.local']) {
    expect(await resolveEffectiveEndpoint({ driver: 'codex' }, {
      OPENAI_API_KEY: 'hidden', OPENAI_BASE_URL: 'http://user:pass@' + hostname + ':9000/token?a=b',
    })).toEqual({ provider: 'openai', channel: 'local-proxy', baseUrlHost: 'http://' + hostname + ':9000' });
  }
  expect(await resolveEffectiveEndpoint({ driver: 'codex' }, { OPENAI_API_KEY: 'hidden', OPENAI_BASE_URL: 'broken' }))
    .toMatchObject({ baseUrlHost: null, channel: 'api-key' });
});

it('selects Pi model and provider endpoints without borrowing unrelated credentials', async () => {
  const dir = await temp();
  const host = { PI_CODING_AGENT_DIR: dir, OPENAI_API_KEY: 'hidden' };
  await write(dir, 'models.json', { providers: {
    other: { apiKey: 'other-private', baseUrl: 'https://unused.example' },
    custom: { baseUrl: 'https://api.example/path', models: [
      { id: 'special', baseUrl: 'http://localhost:8999/secret' }, { id: 'plain' },
    ] },
  } });
  await write(dir, 'auth.json', { custom: { type: 'oauth', access: 'hidden' } });
  expect(await resolveEffectiveEndpoint({ driver: 'pi', model: 'special' }, host))
    .toEqual({ provider: 'custom', channel: 'local-proxy', baseUrlHost: 'http://localhost:8999' });
  expect(await resolveEffectiveEndpoint({ driver: 'pi', model: 'custom/plain' }, host))
    .toEqual({ provider: 'custom', channel: 'oauth', baseUrlHost: 'https://api.example' });
  expect(await resolveEffectiveEndpoint({ driver: 'pi', model: 'other/plain' }, host))
    .toEqual({ provider: 'other', channel: 'api-key', baseUrlHost: 'https://unused.example' });
  expect(await resolveEffectiveEndpoint({ driver: 'pi', model: 'openai/gpt' }, host))
    .toMatchObject({ provider: 'openai', channel: 'api-key' });
});

it('uses isolated Claude settings and the matching ACP login channel', async () => {
  const dir = await temp();
  await write(dir, 'settings.json', { env: { ANTHROPIC_BASE_URL: 'https://x:y@vendor.example/path?query', ANTHROPIC_AUTH_TOKEN: 'private' } });
  expect(await resolveEffectiveEndpoint({ driver: 'claude' }, { CLAUDE_CONFIG_DIR: dir }))
    .toEqual({ provider: 'anthropic', channel: 'api-key', baseUrlHost: 'https://vendor.example' });
  expect(await resolveEffectiveEndpoint({ driver: 'claude' }, { CLAUDE_CODE_OAUTH_TOKEN: 'private' }))
    .toMatchObject({ channel: 'oauth' });
  const acp = (acpPreset: 'agy' | 'opencode' | 'copilot' | 'custom', env = {}) =>
    resolveEffectiveEndpoint({ driver: 'acp', acpPreset }, env);
  expect((await acp('agy')).channel).toBe('oauth');
  expect((await acp('opencode')).channel).toBe('unknown');
  expect((await acp('opencode', { GEMINI_API_KEY: 'private' })).channel).toBe('api-key');
  expect((await acp('copilot', { GH_TOKEN: 'private' })).channel).toBe('api-key');
  await fs.mkdir(path.join(dir, '.copilot'));
  await write(dir, '.copilot/config.json', { lastLoggedInUser: { host: 'github.com', login: 'private' } });
  expect((await acp('copilot', { HOME: dir })).channel).toBe('oauth');
  expect((await acp('custom', { OPENAI_API_KEY: 'private' })).channel).toBe('unknown');
});

it('does not echo provider IDs containing configured credentials and resolves unambiguous Pi models', async () => {
  const dir = await temp();
  await fs.writeFile(path.join(dir, 'config.toml'), 'model_provider = "private-canary"');
  expect.soft((await resolveEffectiveEndpoint({ driver: 'codex' }, {
    CODEX_HOME: dir, OPENAI_API_KEY: 'private-canary',
  })).provider).toBeNull();
  const model = 'some-vendor/model-x';
  await write(dir, 'models.json', { providers: {
    proxy: { baseUrl: 'https://gateway.invalid/v1', apiKey: 'key', models: [{ id: model }] },
  } });
  expect.soft(await resolveEffectiveEndpoint({ driver: 'pi', model }, { PI_CODING_AGENT_DIR: dir }))
    .toEqual({ provider: 'proxy', channel: 'api-key', baseUrlHost: 'https://gateway.invalid' });
  expect.soft(await resolveEffectiveEndpoint({ driver: 'pi', model: 'gpt' }, { OPENAI_API_KEY: 'private-key' }))
    .toMatchObject({ provider: 'openai', channel: 'api-key' });
});

it('inspects the isolated Codex endpoint and resolves Pi only for an explicit model', async () => {
  const cwd = await temp();
  const env = { CODEX_HOME: cwd, PI_CODING_AGENT_DIR: cwd, OPENAI_BASE_URL: 'https://unused.example' };
  await write(cwd, 'models.json', { providers: {
    vendor: { baseUrl: 'https://user:pwd@vendor.example/v1?key=secret', apiKey: 'test-key' },
  } });
  expect(await getDriver('codex').inspect({ cwd, env })).toMatchObject({
    effectiveEndpoint: { provider: 'openai', channel: 'unknown', baseUrlHost: null },
  });
  expect(await getDriver('pi').inspect({ cwd, env })).not.toHaveProperty('effectiveEndpoint');
  const info = await getDriver('pi').inspect({ cwd, env, model: 'vendor/id', effort: 'low' });
  expect(info).toMatchObject({
    requestedModel: 'vendor/id',
    effectiveEndpoint: { provider: 'vendor', channel: 'api-key', baseUrlHost: 'https://vendor.example' },
  });
  await expect(getDriver('pi').inspect({ cwd, env, model: 'vendor/id', effort: '-unsafe' })).rejects.toThrow();
});
