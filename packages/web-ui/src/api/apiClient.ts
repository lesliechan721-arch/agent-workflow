import type {
  ActiveWorkContextRef,
  BootstrapResponse,
  CliReceipt,
  ContextQuery,
  FsListResponse,
  LifecycleData,
  LifecycleRequest,
  PlatformTarget,
  PluginDetailResponse,
  PluginsOverviewResponse,
  SourceMutationData,
  SourceMutationRequest,
  SourceStatusData,
  TargetListData,
  UiLocale,
  UiStateSnapshot,
} from '../types.ts';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(`API error ${status}: ${code}`);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

export interface ApiClientOptions {
  getToken: () => string | null;
  onUnauthorized?: () => void;
  fetchImpl?: typeof fetch;
}

function buildContextParams(ctx?: ContextQuery, extra?: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  if (ctx?.context) params.set('context', ctx.context);
  if (ctx?.context === 'project' && ctx.projectRoot) params.set('projectRoot', ctx.projectRoot);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) params.set(k, v);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function contextRefToQuery(ref: ActiveWorkContextRef): ContextQuery {
  if (ref === 'user') return { context: 'user' };
  return { context: 'project', projectRoot: ref.projectRoot };
}

export function createApiClient(options: ApiClientOptions) {
  const doFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  async function request<T>(
    path: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const token = options.getToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await doFetch(`/api${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    });

    if (response.status === 401) {
      options.onUnauthorized?.();
      throw new ApiClientError(401, 'unauthorized');
    }

    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      const code = typeof payload?.code === 'string' ? payload.code : 'requestFailed';
      throw new ApiClientError(response.status, code);
    }
    return payload as T;
  }

  return {
    request,

    getBootstrap(signal?: AbortSignal): Promise<BootstrapResponse> {
      return request<BootstrapResponse>('/bootstrap', { signal });
    },

    patchUiState(patch: {
      locale?: UiLocale | null;
      onboardingDismissed?: boolean;
      lastActiveContext?: ActiveWorkContextRef;
    }): Promise<UiStateSnapshot> {
      return request<UiStateSnapshot>('/ui-state', { method: 'PATCH', body: patch });
    },

    listFs(dirPath?: string, signal?: AbortSignal): Promise<FsListResponse> {
      const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      return request<FsListResponse>(`/fs/list${qs}`, { signal });
    },

    resolveProject(dirPath: string, addedVia: 'browse' | 'manual'): Promise<UiStateSnapshot> {
      return request<UiStateSnapshot>('/projects/resolve', {
        method: 'POST',
        body: { path: dirPath, addedVia },
      });
    },

    pinProject(projectRoot: string, pinned: boolean): Promise<UiStateSnapshot> {
      return request<UiStateSnapshot>(`/projects/${encodeURIComponent(projectRoot)}`, {
        method: 'PATCH',
        body: { pinned },
      });
    },

    removeProjectRecord(projectRoot: string): Promise<UiStateSnapshot> {
      return request<UiStateSnapshot>(`/projects/${encodeURIComponent(projectRoot)}`, {
        method: 'DELETE',
      });
    },

    getTargets(ctx?: ContextQuery, signal?: AbortSignal): Promise<CliReceipt<TargetListData>> {
      return request<CliReceipt<TargetListData>>(`/targets${buildContextParams(ctx)}`, { signal });
    },

    setTargets(body: ContextQuery & {
      targets: PlatformTarget[];
      force?: boolean;
      apply?: boolean;
      yes?: boolean;
    }): Promise<CliReceipt<TargetListData & LifecycleData>> {
      return request<CliReceipt<TargetListData & LifecycleData>>('/targets', { method: 'POST', body });
    },

    getPlugins(
      ctx: ContextQuery,
      locale: UiLocale,
      signal?: AbortSignal,
    ): Promise<PluginsOverviewResponse> {
      return request<PluginsOverviewResponse>(
        `/plugins${buildContextParams(ctx, { locale })}`,
        { signal },
      );
    },

    getPluginDetail(
      sourceId: string,
      pluginName: string,
      ctx: ContextQuery,
      locale: UiLocale,
      signal?: AbortSignal,
    ): Promise<PluginDetailResponse> {
      return request<PluginDetailResponse>(
        `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(pluginName)}${buildContextParams(ctx, { locale })}`,
        { signal },
      );
    },

    getPluginConfig(
      sourceId: string,
      pluginName: string,
      ctx: ContextQuery,
      locale: UiLocale,
      platform?: PlatformTarget,
      signal?: AbortSignal,
    ): Promise<{ schema: CliReceipt; get: CliReceipt }> {
      return request<{ schema: CliReceipt; get: CliReceipt }>(
        `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(pluginName)}/config${buildContextParams(ctx, { locale, platform })}`,
        { signal },
      );
    },

    postPluginConfigSuggestions(
      sourceId: string,
      pluginName: string,
      body: ContextQuery & {
        fieldPath: string;
        deps?: Record<string, unknown>;
        timeoutMs?: number;
        platform?: PlatformTarget;
      },
      signal?: AbortSignal,
    ): Promise<CliReceipt> {
      return request<CliReceipt>(
        `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(pluginName)}/config/suggestions`,
        { method: 'POST', body, signal },
      );
    },

    patchPluginConfig(
      sourceId: string,
      pluginName: string,
      body: ContextQuery & {
        set?: Record<string, unknown>;
        unset?: string[];
        platform?: PlatformTarget;
        apply?: boolean;
        yes?: boolean;
        scriptTimeoutMs?: number;
      },
      signal?: AbortSignal,
    ): Promise<CliReceipt> {
      return request<CliReceipt>(
        `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(pluginName)}/config`,
        { method: 'POST', body, signal },
      );
    },

    applyPluginConfig(
      sourceId: string,
      pluginName: string,
      body: ContextQuery & {
        targets?: PlatformTarget[];
        platform?: PlatformTarget;
        yes?: boolean;
        scriptTimeoutMs?: number;
      },
      signal?: AbortSignal,
    ): Promise<CliReceipt> {
      return request<CliReceipt>(
        `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(pluginName)}/config/apply`,
        { method: 'POST', body, signal },
      );
    },

    resetPluginConfig(
      sourceId: string,
      pluginName: string,
      body: ContextQuery & {
        yes: true;
        platform?: PlatformTarget;
        apply?: boolean;
        scriptTimeoutMs?: number;
      },
      signal?: AbortSignal,
    ): Promise<CliReceipt> {
      return request<CliReceipt>(
        `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(pluginName)}/config/reset`,
        { method: 'POST', body, signal },
      );
    },

    previewLifecycle(body: LifecycleRequest, signal?: AbortSignal): Promise<CliReceipt<LifecycleData>> {
      const { yes: _omitYes, ...previewBody } = body;
      return request<CliReceipt<LifecycleData>>('/lifecycle/preview', {
        method: 'POST',
        body: previewBody,
        signal,
      });
    },

    executeLifecycle(body: LifecycleRequest, signal?: AbortSignal): Promise<CliReceipt<LifecycleData>> {
      return request<CliReceipt<LifecycleData>>('/lifecycle/execute', {
        method: 'POST',
        body,
        signal,
      });
    },

    getSources(signal?: AbortSignal): Promise<CliReceipt<SourceStatusData>> {
      return request<CliReceipt<SourceStatusData>>('/sources', { signal });
    },

    checkSource(sourceId: string, signal?: AbortSignal): Promise<CliReceipt<SourceStatusData>> {
      return request<CliReceipt<SourceStatusData>>(`/sources/${encodeURIComponent(sourceId)}/check`, {
        method: 'POST',
        body: {},
        signal,
      });
    },

    previewSourceMutation(body: SourceMutationRequest, signal?: AbortSignal): Promise<CliReceipt<SourceMutationData>> {
      const { yes: _omitYes, ...previewBody } = body;
      return request<CliReceipt<SourceMutationData>>('/sources/preview', {
        method: 'POST',
        body: previewBody,
        signal,
      });
    },

    executeSourceMutation(body: SourceMutationRequest, signal?: AbortSignal): Promise<CliReceipt<SourceMutationData>> {
      return request<CliReceipt<SourceMutationData>>('/sources/execute', {
        method: 'POST',
        body,
        signal,
      });
    },

    shutdownSession(): Promise<{ accepted: boolean; waitingForWrite: boolean }> {
      return request<{ accepted: boolean; waitingForWrite: boolean }>('/session/shutdown', {
        method: 'POST',
        body: {},
      });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
