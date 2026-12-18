import type {
  ActiveWorkContextRef,
  BootstrapResponse,
  CliReceipt,
  CommandPackageSyncData,
  ConfigProfileApplyData,
  ConfigProfileApplyProgressEventDto,
  ConfigProfileApplyRequest,
  ConfigProfileApplyStreamFrame,
  ConfigProfileDeleteData,
  ConfigProfileEditData,
  ConfigProfileEditRequest,
  ConfigProfileListData,
  ConfigProfileSaveData,
  ConfigProfileSaveRequest,
  ConfigProfileShowData,
  ConfigProfileSuggestionsRequest,
  ConfigProfileViewRequest,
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

export type ProfileApplyStreamOutcome =
  | { kind: 'receipt'; receipt: CliReceipt<ConfigProfileApplyData> }
  | { kind: 'error'; code: string; status: number; message?: string }
  | { kind: 'streamDisconnected'; message?: string };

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

    listProfiles(
      ctx: ContextQuery,
      locale: UiLocale,
      signal?: AbortSignal,
    ): Promise<CliReceipt<ConfigProfileListData>> {
      return request<CliReceipt<ConfigProfileListData>>(
        `/profiles${buildContextParams(ctx, { locale })}`,
        { signal },
      );
    },

    getProfile(
      id: string,
      ctx: ContextQuery,
      locale: UiLocale,
      signal?: AbortSignal,
    ): Promise<CliReceipt<ConfigProfileShowData>> {
      return request<CliReceipt<ConfigProfileShowData>>(
        `/profiles/${encodeURIComponent(id)}${buildContextParams(ctx, { locale })}`,
        { signal },
      );
    },

    saveProfile(
      body: ConfigProfileSaveRequest,
      signal?: AbortSignal,
    ): Promise<CliReceipt<ConfigProfileSaveData>> {
      return request<CliReceipt<ConfigProfileSaveData>>('/profiles', {
        method: 'POST',
        body,
        signal,
      });
    },

    validateProfile(
      id: string,
      body: ConfigProfileEditRequest,
      signal?: AbortSignal,
    ): Promise<CliReceipt<ConfigProfileEditData>> {
      return request<CliReceipt<ConfigProfileEditData>>(
        `/profiles/${encodeURIComponent(id)}/validate`,
        { method: 'POST', body, signal },
      );
    },

    editProfile(
      id: string,
      body: ConfigProfileEditRequest,
      signal?: AbortSignal,
    ): Promise<CliReceipt<ConfigProfileEditData>> {
      return request<CliReceipt<ConfigProfileEditData>>(
        `/profiles/${encodeURIComponent(id)}`,
        { method: 'PUT', body, signal },
      );
    },

    deleteProfile(
      id: string,
      ctx: ContextQuery,
      signal?: AbortSignal,
    ): Promise<CliReceipt<ConfigProfileDeleteData>> {
      return request<CliReceipt<ConfigProfileDeleteData>>(
        `/profiles/${encodeURIComponent(id)}${buildContextParams(ctx)}`,
        { method: 'DELETE', signal },
      );
    },

    getProfileConfigView(
      id: string,
      body: ConfigProfileViewRequest,
      signal?: AbortSignal,
    ): Promise<CliReceipt<Record<string, unknown>>> {
      return request<CliReceipt<Record<string, unknown>>>(
        `/profiles/${encodeURIComponent(id)}/config-view`,
        { method: 'POST', body, signal },
      );
    },

    postProfileSuggestions(
      id: string,
      body: ConfigProfileSuggestionsRequest,
      signal?: AbortSignal,
    ): Promise<CliReceipt<Record<string, unknown>>> {
      return request<CliReceipt<Record<string, unknown>>>(
        `/profiles/${encodeURIComponent(id)}/suggestions`,
        { method: 'POST', body, signal },
      );
    },

    previewApplyProfile(
      id: string,
      body: ConfigProfileApplyRequest,
      signal?: AbortSignal,
    ): Promise<CliReceipt<ConfigProfileApplyData>> {
      const { yes: _omitYes, ...previewBody } = body;
      return request<CliReceipt<ConfigProfileApplyData>>(
        `/profiles/${encodeURIComponent(id)}/apply/preview`,
        { method: 'POST', body: previewBody, signal },
      );
    },

    async applyProfileStream(
      id: string,
      body: ConfigProfileApplyRequest,
      handlers: {
        onProgress?: (event: ConfigProfileApplyProgressEventDto) => void;
        signal?: AbortSignal;
      } = {},
    ): Promise<ProfileApplyStreamOutcome> {
      const token = options.getToken();
      const headers: Record<string, string> = {
        Accept: 'application/x-ndjson, application/json',
        'Content-Type': 'application/json',
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      let response: Response;
      try {
        response = await doFetch(`/api/profiles/${encodeURIComponent(id)}/apply`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: handlers.signal,
        });
      } catch (err) {
        if (handlers.signal?.aborted) {
          throw err;
        }
        return {
          kind: 'streamDisconnected',
          message: err instanceof Error ? err.message : undefined,
        };
      }

      if (response.status === 401) {
        options.onUnauthorized?.();
        throw new ApiClientError(401, 'unauthorized');
      }

      if (!response.ok) {
        const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
        const code = typeof payload?.code === 'string' ? payload.code : 'requestFailed';
        throw new ApiClientError(response.status, code);
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('application/x-ndjson')) {
        const receipt = await response.json().catch(() => null) as CliReceipt<ConfigProfileApplyData> | null;
        if (!receipt) return { kind: 'streamDisconnected' };
        return { kind: 'receipt', receipt };
      }

      if (!response.body) {
        return { kind: 'streamDisconnected' };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let terminal: ProfileApplyStreamOutcome | null = null;

      const processLine = (rawLine: string): void => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: ConfigProfileApplyStreamFrame | null = null;
        try {
          parsed = JSON.parse(line) as ConfigProfileApplyStreamFrame;
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object' || !('event' in parsed)) return;
        if (parsed.event === 'progress') {
          handlers.onProgress?.(parsed);
        } else if (parsed.event === 'result') {
          terminal = { kind: 'receipt', receipt: parsed.receipt };
        } else if (parsed.event === 'error') {
          terminal = {
            kind: 'error',
            code: parsed.code,
            status: parsed.status,
            message: parsed.message,
          };
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx);
            buffer = buffer.slice(newlineIdx + 1);
            processLine(line);
            newlineIdx = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          processLine(buffer);
        }
      } catch (err) {
        if (terminal) return terminal;
        return {
          kind: 'streamDisconnected',
          message: err instanceof Error ? err.message : undefined,
        };
      } finally {
        reader.releaseLock();
      }

      return terminal ?? { kind: 'streamDisconnected' };
    },

    previewCommandPackageSync(
      sourceId: string,
      packageName: string,
      body: ContextQuery,
      signal?: AbortSignal,
    ): Promise<CliReceipt<CommandPackageSyncData>> {
      return request<CliReceipt<CommandPackageSyncData>>(
        `/commands/${encodeURIComponent(sourceId)}/${encodeURIComponent(packageName)}/sync/preview`,
        { method: 'POST', body, signal },
      );
    },

    syncCommandPackage(
      sourceId: string,
      packageName: string,
      body: ContextQuery & { yes: true },
      signal?: AbortSignal,
    ): Promise<CliReceipt<CommandPackageSyncData>> {
      return request<CliReceipt<CommandPackageSyncData>>(
        `/commands/${encodeURIComponent(sourceId)}/${encodeURIComponent(packageName)}/sync`,
        { method: 'POST', body, signal },
      );
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
