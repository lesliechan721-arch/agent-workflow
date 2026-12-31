import type {
  ActiveWorkContextRef,
  BootstrapResponse,
  CliReceipt,
  CliRestartResponse,
  CommandPackageSyncData,
  ConfigProfileApplyData,
  OperationProgressFrame,
  ConfigProfileApplyRequest,
  OperationStreamFrame,
  NetworkProxyRequest,
  NetworkProxyView,
  PickDirectoryRequest,
  PickDirectoryResult,
  PluginConfigPatchRequest,
  TargetExclusionRequest,
  HostConfigRecoverRequest,
  HostConfigRevealFolderRequest,
  HostConfigRevealFolderResponse,
  TargetRecoverConfigData,
  ConfigProfilePruneData,
  ConfigProfilePruneRequest,
  ConfigProfileCopyData,
  ConfigProfileCopyRequest,
  ConfigProfileUpdateData,
  ConfigProfileUpdateRequest,
  ConfigProfileDeleteData,
  ConfigProfileEditData,
  ConfigProfileEditRequest,
  ConfigProfileListData,
  ConfigProfileSaveData,
  ConfigProfileSaveRequest,
  ConfigProfileShowData,
  ConfigProfileSuggestionsRequest,
  ConfigSuggestionsRequest,
  ConfigProfileViewRequest,
  ContextQuery,
  CliUpdateChannel,
  CliUpdateCheckData,
  CliUpdateApplyData,
  CliUpdatePreferencesRequest,
  CliUpdatePreferencesData,
  CliUpdateExecuteRequest,
  LifecycleData,
  LifecycleRequest,
  PlatformTarget,
  PluginDetailResponse,
  PluginsOverviewResponse,
  SourceMutationData,
  SourceMutationRequest,
  SourceStatusData,
  SourcesResponse,
  TargetListData,
  UiLocale,
  UiStateSnapshot,
} from '../types.ts';

export type ProgressListener = (frame: OperationProgressFrame) => void;
type TargetsRequest = ContextQuery & {
  targets: PlatformTarget[];
  force?: boolean;
  apply?: boolean;
  yes?: boolean;
};

interface ProfileStreamHandlers {
  signal?: AbortSignal;
  onProgress?: ProgressListener;
}

export type ProfileApplyStreamOutcome<T extends ConfigProfileApplyData = ConfigProfileApplyData> =
  | { kind: 'receipt'; receipt: CliReceipt<T> }
  | { kind: 'error'; code: string; status: number; message?: string }
  | { kind: 'streamDisconnected'; message?: string };

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, readonly reasonCode?: string) {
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

  async function send(
    path: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal },
    accept?: 'application/x-ndjson' | 'text/event-stream',
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    const token = options.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (accept) headers.Accept = accept;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await doFetch(`/api${path}`, {
      method: init.method ?? 'GET', headers,
      body: JSON.stringify(init.body), signal: init.signal,
    });
    if (response.status === 401) {
      options.onUnauthorized?.();
      throw new ApiClientError(401, 'unauthorized');
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new ApiClientError(response.status, typeof payload?.code === 'string' ? payload.code : 'requestFailed',
        typeof payload?.reasonCode === 'string' ? payload.reasonCode : undefined);
    }
    return response;
  }

  async function request<T>(
    path: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const response = await send(path, init);
    return response.json();
  }

  async function streamNdjson<T extends object>(
    path: string, body: object, signal?: AbortSignal, onProgress?: ProgressListener,
    method: 'POST' | 'PUT' = 'POST',
  ): Promise<CliReceipt<T>> {
    function terminal(receipt: CliReceipt<T>): CliReceipt<T> {
      const result = receipt?.result;
      if (!Number.isInteger(receipt?.exitCode) || !result?.data || typeof result.data !== 'object'
        || !Array.isArray(result.diagnostics) || !['success', 'partial', 'blocked', 'failed'].includes(result.status)) {
        throw new ApiClientError(0, 'streamDisconnected');
      }
      return receipt;
    }
    try {
      const response = await send(path, { method, body, signal }, 'application/x-ndjson');
      if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
        return terminal(await response.json());
      }
      if (!response.body) throw new ApiClientError(0, 'streamDisconnected');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let operationId: string | undefined;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split('\n');
          buffer = done ? '' : lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const frame: OperationStreamFrame<T> = JSON.parse(line);
            if (frame.event === 'error') throw new ApiClientError(frame.status, frame.code);
            if (frame.event === 'result') {
              const resultId = frame.receipt.result.data.operationId;
              if (operationId && resultId && resultId !== operationId) throw new ApiClientError(0, 'streamDisconnected');
              return terminal(frame.receipt);
            }
            if (frame.event === 'progress' && frame.protocol === 'aw.progress.v1') {
              operationId ??= frame.operationId;
              if (frame.operationId === operationId) onProgress?.(frame);
            }
          }
          if (done) throw new ApiClientError(0, 'streamDisconnected');
        }
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (signal?.aborted || error instanceof ApiClientError) throw error;
      throw new ApiClientError(0, 'streamDisconnected');
    }
  }

  function preview<T extends object>(path: string, body: ContextQuery & { yes?: boolean }, signal?: AbortSignal) {
    const { yes: _yes, ...payload } = body;
    return request<CliReceipt<T>>(`${path}/preview`, { method: 'POST', body: payload, signal });
  }

  async function profileStream<T extends ConfigProfileApplyData>(
    path: string, body: object, handlers: ProfileStreamHandlers = {}, method: 'POST' | 'PUT' = 'POST',
  ): Promise<ProfileApplyStreamOutcome<T>> {
    try {
      const receipt = await streamNdjson<T>(path, body, handlers.signal, handlers.onProgress, method);
      return { kind: 'receipt', receipt };
    } catch (error) {
      if (handlers.signal?.aborted || !(error instanceof ApiClientError) || error.status === 401) throw error;
      if (error.code === 'streamDisconnected') return { kind: 'streamDisconnected' };
      return { kind: 'error', code: error.code, status: error.status };
    }
  }

  function configPath(sourceId: string, name: string): string {
    return `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(name)}/config`;
  }

  return {
    request,

    pickDirectory(body: PickDirectoryRequest = {}, signal?: AbortSignal) {
      return request<PickDirectoryResult>('/fs/pick-directory', { method: 'POST', body, signal });
    },

    getProxy(signal?: AbortSignal) {
      return request<CliReceipt<NetworkProxyView>>('/proxy', { signal });
    },

    putProxy(body: NetworkProxyRequest, signal?: AbortSignal) {
      return request<CliReceipt<NetworkProxyView>>('/proxy', { method: 'PUT', body, signal });
    },

    getBootstrap(signal?: AbortSignal): Promise<BootstrapResponse> {
      return request<BootstrapResponse>('/bootstrap', { signal });
    },

    patchUiState(patch: {
      locale?: UiLocale | null;
      onboardingDismissed?: boolean;
      activeProjectRoot?: string | null;
    }): Promise<UiStateSnapshot> {
      return request<UiStateSnapshot>('/ui-state', { method: 'PATCH', body: patch });
    },

    getCliUpdate(channel?: CliUpdateChannel, signal?: AbortSignal) {
      return request<CliReceipt<CliUpdateCheckData>>(`/cli-update${buildContextParams(undefined, { channel })}`, { signal });
    },

    updateCliUpdatePreferences(body: CliUpdatePreferencesRequest, signal?: AbortSignal) {
      return request<CliReceipt<CliUpdatePreferencesData>>('/cli-update/preferences', { method: 'PUT', body, signal });
    },

    executeCliUpdate(body: CliUpdateExecuteRequest = {}, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<CliUpdateApplyData>('/cli-update/execute', body, signal, onProgress);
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

    previewTargets(body: TargetsRequest & { apply: true }, signal?: AbortSignal) {
      return preview<TargetListData & LifecycleData>('/targets', body, signal);
    },

    setTargets(body: TargetsRequest, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<TargetListData & LifecycleData>('/targets', body, signal, onProgress);
    },

    previewHostConfigRecovery(body: HostConfigRecoverRequest, signal?: AbortSignal) {
      return preview<TargetRecoverConfigData>('/targets/host-config/recover', body, signal);
    },

    executeHostConfigRecovery(body: HostConfigRecoverRequest, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<TargetRecoverConfigData>('/targets/host-config/recover', body, signal, onProgress);
    },

    revealHostConfigFolder(body: HostConfigRevealFolderRequest, signal?: AbortSignal) {
      return request<HostConfigRevealFolderResponse>('/targets/host-config/reveal-folder', { method: 'POST', body, signal });
    },

    previewTargetExclusion(body: TargetExclusionRequest, signal?: AbortSignal) {
      return preview<TargetListData & LifecycleData>('/targets/exclusion', body, signal);
    },

    executeTargetExclusion(body: TargetExclusionRequest, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<TargetListData & LifecycleData>('/targets/exclusion', body, signal, onProgress);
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
      body: ConfigSuggestionsRequest,
      signal?: AbortSignal,
    ): Promise<CliReceipt> {
      return request<CliReceipt>(
        `/plugins/${encodeURIComponent(sourceId)}/${encodeURIComponent(pluginName)}/config/suggestions`,
        { method: 'POST', body, signal },
      );
    },

    previewPluginConfigPatch(sourceId: string, name: string, body: PluginConfigPatchRequest, signal?: AbortSignal) {
      return preview<LifecycleData>(configPath(sourceId, name), body, signal);
    },

    patchPluginConfig(sourceId: string, name: string, body: PluginConfigPatchRequest, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<Record<string, unknown>>(configPath(sourceId, name), body, signal, onProgress);
    },

    previewPluginConfigPurge(sourceId: string, name: string, body: ContextQuery = {}, signal?: AbortSignal) {
      return preview<LifecycleData>(configPath(sourceId, name) + '/purge', body, signal);
    },

    purgePluginConfig(sourceId: string, name: string, body: ContextQuery & { yes: true }, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<LifecycleData>(configPath(sourceId, name) + '/purge', body, signal, onProgress);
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
      onProgress?: ProgressListener,
    ): Promise<CliReceipt> {
      return streamNdjson(configPath(sourceId, pluginName) + '/apply', body, signal, onProgress);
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
      onProgress?: ProgressListener,
    ): Promise<CliReceipt> {
      return streamNdjson(configPath(sourceId, pluginName) + '/reset', body, signal, onProgress);
    },

    previewLifecycle(body: LifecycleRequest, signal?: AbortSignal) {
      return preview<LifecycleData>('/lifecycle', body, signal);
    },

    executeLifecycle(body: LifecycleRequest, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<LifecycleData>('/lifecycle/execute', body, signal, onProgress);
    },

    getSources(signal?: AbortSignal): Promise<SourcesResponse> {
      return request<SourcesResponse>('/sources', { signal });
    },

    checkSource(sourceId: string, signal?: AbortSignal): Promise<CliReceipt<SourceStatusData>> {
      return request<CliReceipt<SourceStatusData>>(`/sources/${encodeURIComponent(sourceId)}/check`, {
        method: 'POST',
        body: {},
        signal,
      });
    },

    previewSourceMutation(body: SourceMutationRequest, signal?: AbortSignal) {
      return preview<SourceMutationData>('/sources', body, signal);
    },

    executeSourceMutation(body: SourceMutationRequest, signal?: AbortSignal, onProgress?: ProgressListener) {
      return streamNdjson<SourceMutationData>('/sources/execute', body, signal, onProgress);
    },

    openSessionEvents(signal?: AbortSignal): Promise<Response> {
      return send('/session/events', { signal }, 'text/event-stream');
    },

    restartCliSession(signal?: AbortSignal): Promise<CliRestartResponse> {
      return request('/cli-update/restart', { method: 'POST', body: {}, signal });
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

    previewPruneProfile(id: string, body: ContextQuery, signal?: AbortSignal) {
      return preview<ConfigProfilePruneData>(`/profiles/${encodeURIComponent(id)}/prune`, body, signal);
    },

    pruneProfileStream(id: string, body: ConfigProfilePruneRequest, handlers?: ProfileStreamHandlers) {
      return profileStream<ConfigProfilePruneData>(`/profiles/${encodeURIComponent(id)}/prune`, body, handlers);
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

    applyProfileStream(id: string, body: ConfigProfileApplyRequest, handlers?: ProfileStreamHandlers) {
      return profileStream<ConfigProfileApplyData>(`/profiles/${encodeURIComponent(id)}/apply`, body, handlers);
    },

    copyProfile(id: string, body: ConfigProfileCopyRequest, signal?: AbortSignal) {
      return request<CliReceipt<ConfigProfileCopyData>>(`/profiles/${encodeURIComponent(id)}/copy`,
        { method: 'POST', body, signal });
    },

    previewUpdateProfile(id: string, body: ConfigProfileUpdateRequest, signal?: AbortSignal) {
      return preview<ConfigProfileUpdateData>(`/profiles/${encodeURIComponent(id)}/update`, body, signal);
    },

    updateProfile(id: string, body: ConfigProfileUpdateRequest, signal?: AbortSignal) {
      return request<CliReceipt<ConfigProfileUpdateData>>(`/profiles/${encodeURIComponent(id)}/update`,
        { method: 'POST', body, signal });
    },

    updateProfileStream(id: string, body: ConfigProfileUpdateRequest, handlers?: ProfileStreamHandlers) {
      return profileStream<ConfigProfileUpdateData>(`/profiles/${encodeURIComponent(id)}/update`, body, handlers);
    },

    editProfileStream(id: string, body: ConfigProfileEditRequest, handlers?: ProfileStreamHandlers) {
      return profileStream<ConfigProfileEditData>(`/profiles/${encodeURIComponent(id)}`, body, handlers, 'PUT');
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
      onProgress?: ProgressListener,
    ): Promise<CliReceipt<CommandPackageSyncData>> {
      return streamNdjson<CommandPackageSyncData>(
        `/commands/${encodeURIComponent(sourceId)}/${encodeURIComponent(packageName)}/sync`,
        body, signal, onProgress,
      );
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
