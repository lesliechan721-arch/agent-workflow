import { act, cleanup, fireEvent, render, screen, waitFor } from './test-utils.tsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, createApiClient } from '../src/api/apiClient.ts';
import {
  buildRestartRedirectUrl,
  clearSessionToken,
  getSessionToken,
  initSessionTokenFromLocation,
  parseTokenInput,
  saveSessionToken,
} from '../src/api/sessionToken.ts';
import { App } from '../src/App.tsx';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('session token extraction and 401 recovery', () => {
  beforeEach(() => {
    clearSessionToken();
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    cleanup();
    clearSessionToken();
    window.history.replaceState(null, '', '/');
  });

  it('extracts #token= into sessionStorage and strips URL fragment immediately', () => {
    window.history.replaceState(null, '', '/#token=abc1234567890abcdef1234567890');
    const res = initSessionTokenFromLocation();
    expect(res.token).toBe('abc1234567890abcdef1234567890');
    expect(window.location.hash).toBe('');
    expect(getSessionToken()).toBe('abc1234567890abcdef1234567890');
    expect(window.sessionStorage.getItem('aw.ui.sessionToken')).toBe('abc1234567890abcdef1234567890');
  });

  it('only redirects to a loopback console, preserving the current host and consuming the version once', () => {
    for (const host of ['localhost', '127.0.0.1']) {
      const url = buildRestartRedirectUrl('http://127.0.0.1:4123/#token=abc_DEF-1', host, '1.2.3+build');
      expect(url).toBe(`http://${host}:4123/#token=abc_DEF-1&restarted=1.2.3%2Bbuild`);
    }
    for (const unsafe of ['bad', 'https://localhost/#token=abc', 'http://example.org/#token=abc',
      'http://localhost.example.org/#token=abc', 'http://user@localhost/#token=abc', 'http://localhost/?token=abc',
      'http://127.0.0.1/#token=%20', 'http://localhost/#token=a&token=b']) {
      expect(buildRestartRedirectUrl(unsafe, 'localhost', '1')).toBeNull();
    }
    history.replaceState(null, '', '/?key=value#token=abc_DEF-1&restarted=1.2.3%2Bbuild');
    expect(initSessionTokenFromLocation()).toMatchObject({ token: 'abc_DEF-1', restartedVersion: '1.2.3+build' });
    expect(location.hash).toBe('');
    expect(location.search).toBe('?key=value');
    expect(initSessionTokenFromLocation().restartedVersion).toBeNull();
  });

  it('opens an authenticated event stream and preserves the restart failure reason', async () => {
    const events = new Response(': connected\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(events)
      .mockResolvedValueOnce(jsonResponse(502, { code: 'cliRestartFailed', reasonCode: 'startTimeout' }));
    const api = createApiClient({ getToken: () => 'test-session', fetchImpl });
    const { signal } = new AbortController();
    expect(await api.openSessionEvents(signal)).toBe(events);
    expect(fetchImpl).toHaveBeenCalledWith('/api/session/events', expect.objectContaining({
      method: 'GET', signal, headers: { Accept: 'text/event-stream', Authorization: 'Bearer test-session' },
    }));
    await expect(api.restartCliSession(signal)).rejects.toMatchObject({
      status: 502, code: 'cliRestartFailed', reasonCode: 'startTimeout',
    });
    expect(fetchImpl).toHaveBeenCalledWith('/api/cli-update/restart', expect.objectContaining({
      method: 'POST', signal, headers: expect.objectContaining({ Authorization: 'Bearer test-session' }),
    }));
  });

  it('parses pasted loopback URLs or raw tokens and rejects invalid strings', () => {
    expect(parseTokenInput('http://127.0.0.1:45678/#token=my_valid_token_123456')).toBe('my_valid_token_123456');
    expect(parseTokenInput('plain_token_value_123456')).toBe('plain_token_value_123456');
    expect(parseTokenInput('not a valid url')).toBeNull();
  });

  it('sends Bearer header, surfaces 409/503 cleanly, and never passes yes:true to preview endpoints', async () => {
    const onUnauthorized = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/lifecycle/preview') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(parsed.yes).toBeUndefined();
        return jsonResponse(200, { exitCode: 0, result: { schemaVersion: 2, command: 'plugin.install', status: 'success', data: { dryRun: true }, diagnostics: [], nextActions: [] } });
      }
      if (url === '/api/targets') {
        return jsonResponse(409, { code: 'writeInProgress' });
      }
      if (url === '/api/sources') {
        return jsonResponse(503, { code: 'sessionShuttingDown' });
      }
      return jsonResponse(401, { code: 'unauthorized' });
    });

    const client = createApiClient({
      getToken: () => 'tok-test-1234567890',
      onUnauthorized,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await client.previewLifecycle({ action: 'install', plugins: ['official/demo'], scope: 'user', yes: true });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/lifecycle/preview',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer tok-test-1234567890' }),
      }),
    );

    await expect(client.getTargets()).rejects.toMatchObject({ status: 409, code: 'writeInProgress' });
    await expect(client.getSources()).rejects.toMatchObject({ status: 503, code: 'sessionShuttingDown' });
    await expect(client.getBootstrap()).rejects.toBeInstanceOf(ApiClientError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it.each([200, 401])('starts presence on reload without waiting for bootstrap (events %i)', async status => {
    sessionStorage.setItem('aw.ui.sessionToken', 'reload-session');
    const events = vi.fn(() => status === 200
      ? new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } })
      : jsonResponse(401, { code: 'unauthorized' }));
    const fetchMock = vi.fn<typeof fetch>(async path => {
      if (path === '/api/session/events') return events();
      if (status === 401) return new Promise<Response>(() => {});
      return jsonResponse(409, { code: 'cliUpgradeInProgress' });
    });
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await act(async () => { render(<App />); });
      expect(fetchMock).toHaveBeenCalledWith('/api/bootstrap', expect.anything());
      expect(fetchMock).toHaveBeenCalledWith('/api/session/events', expect.objectContaining({
        method: 'GET', headers: { Accept: 'text/event-stream', Authorization: 'Bearer reload-session' },
      }));
      expect(getSessionToken()).toBe(status === 200 ? 'reload-session' : null);
      expect(events).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(events).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('clears stale sessionStorage token on 401 and recovers when user pastes a fresh URL', async () => {
    saveSessionToken('stale-token-0000000000000000');
    const validToken = 'fresh_token_1234567890abcdef';

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.Authorization !== `Bearer ${validToken}`) {
        return jsonResponse(401, { code: 'unauthorized' });
      }
      const url = String(input);
      if (url === '/api/bootstrap') {
        return jsonResponse(200, {
          cwd: '/tmp/repo',
          uiState: { schemaVersion: 1, locale: 'en', onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
          projects: [],
          activeProjectRoot: null,
          cli: { version: '0.1.0', capabilities: [], upgradeState: { kind: 'none' as const } },
        });
      }
      if (url.startsWith('/api/targets')) {
        return jsonResponse(200, { exitCode: 0, result: { schemaVersion: 2, command: 'target.list', status: 'success', data: { availability: [{ id: 'codex', selected: true, availability: 'available' }] }, diagnostics: [], nextActions: [] } });
      }
      if (url.startsWith('/api/plugins')) {
        return jsonResponse(200, {
          list: { exitCode: 0, result: { schemaVersion: 2, command: 'plugin.list', status: 'success', data: { items: [] }, diagnostics: [], nextActions: [] } },
          status: { exitCode: 0, result: { schemaVersion: 2, command: 'plugin.status', status: 'success', data: { inventory: [] }, diagnostics: [], nextActions: [] } },
        });
      }
      if (url.startsWith('/api/sources')) {
        return jsonResponse(200, { exitCode: 0, result: { schemaVersion: 2, command: 'source.status', status: 'success', data: { sources: [] }, diagnostics: [], nextActions: [] } });
      }
      return jsonResponse(404, { code: 'notFound' });
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    // Stale token triggers 401 -> cleared and expired gate shown
    await waitFor(() => {
      expect(getSessionToken()).toBeNull();
    });
    const input = await screen.findByLabelText(/本地访问地址|Local URL/i);
    fireEvent.change(input, { target: { value: `http://127.0.0.1:41234/#token=${validToken}` } });
    fireEvent.click(screen.getByRole('button', { name: /进入控制台|Open console/i }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Plugins' })).toBeTruthy();
    });
  });
});

it('routes CLI checks and preferences and never replays an interrupted upgrade stream', async () => {
  const progress = { protocol: 'aw.progress.v1', event: 'progress', operationId: 'update', operationKind: 'cli-update',
    stage: 'install', status: 'running' };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(jsonResponse(409, { code: 'cliUpgradeInProgress' }))
    .mockResolvedValueOnce(jsonResponse(409, { code: 'cliRestartRequired' }))
    .mockResolvedValueOnce(new Response(JSON.stringify(progress) + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } }));
  const api = createApiClient({ getToken: () => 'test', fetchImpl });
  await expect(api.getCliUpdate('beta')).rejects.toMatchObject({ code: 'cliUpgradeInProgress' });
  await expect(api.updateCliUpdatePreferences({ autoUpdate: true })).rejects.toMatchObject({ code: 'cliRestartRequired' });
  const onProgress = vi.fn();
  await expect(api.executeCliUpdate({ trigger: 'auto' }, undefined, onProgress)).rejects.toMatchObject({ code: 'streamDisconnected' });
  expect(onProgress).toHaveBeenCalledWith(progress);
  expect(fetchImpl.mock.calls).toEqual([
    ['/api/cli-update?channel=beta', expect.objectContaining({ method: 'GET' })],
    ['/api/cli-update/preferences', expect.objectContaining({ method: 'PUT', body: '{"autoUpdate":true}' })],
    ['/api/cli-update/execute', expect.objectContaining({ method: 'POST', body: '{"trigger":"auto"}',
      headers: expect.objectContaining({ Accept: 'application/x-ndjson' }) })],
  ]);
});
