import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import {
  ApiClientError,
  contextRefToQuery,
  createApiClient,
  type ApiClient,
} from './api/apiClient.ts';
import {
  clearSessionToken,
  initSessionTokenFromLocation,
  saveSessionToken,
} from './api/sessionToken.ts';
import { ModalDialog } from './components/ModalDialog.tsx';
import { AgentsView } from './features/agents/AgentsView.tsx';
import { TokenGate } from './features/auth/TokenGate.tsx';
import { getConfigMessages } from './features/config/configMessages.ts';
import { ConfigWorkspace } from './features/config/ConfigWorkspace.tsx';
import { OperationModal, type PendingOperationSpec } from './features/lifecycle/OperationModal.tsx';
import { OnboardingFlow } from './features/onboarding/OnboardingFlow.tsx';
import { PluginDetailDrawer } from './features/plugins/PluginDetailDrawer.tsx';
import { PluginsGridView } from './features/plugins/PluginsGridView.tsx';
import { getProfileMessages } from './features/profiles/profileMessages.ts';
import { ProfilesView } from './features/profiles/ProfilesView.tsx';
import { AddProjectModal } from './features/projects/AddProjectModal.tsx';
import { Sidebar, type NavSection } from './features/sidebar/Sidebar.tsx';
import { SourcesView } from './features/sources/SourcesView.tsx';
import { detectBrowserLocale, getMessages } from './i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  BootstrapResponse,
  PlatformTarget,
  PluginCatalogItem,
  ProjectHistoryEntry,
  SourceMutationRequest,
  SourceStatusEntry,
  TargetAvailabilityEntry,
  UiLocale,
  UiStateSnapshot,
} from './types.ts';
import { LatestAsyncTask } from './utils/latestAsyncTask.ts';
import { LocalePersistController } from './utils/localePersistController.ts';
import {
  buildPluginSummaries,
  isPluginStatusUnreadable,
  type PluginStatusMeta,
  type PluginStatusPayload,
  type PluginSummaryView,
} from './utils/pluginStatus.ts';
import styles from './App.module.css';

function createAppControllers(canPersist: () => boolean) {
  return {
    locale: new LocalePersistController(canPersist),
    plugins: new LatestAsyncTask(),
    targets: new LatestAsyncTask(),
    sources: new LatestAsyncTask(),
  };
}

function formatReadReceiptDiagnostic(
  meta: PluginStatusMeta | undefined,
  label: string,
  m: ReturnType<typeof getMessages>,
): string | null {
  if (!meta || (meta.status !== 'blocked' && meta.status !== 'failed')) {
    return null;
  }
  const statusText = meta.status === 'blocked' ? m.outcomeBlocked : m.outcomeFailed;
  const diagnostics = meta.diagnostics ?? [];
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const picked = errors.length > 0 ? errors : diagnostics;
  const details = picked
    .map((diag) => {
      const msg = diag.message?.trim();
      const code = diag.code?.trim();
      if (msg && code && !msg.includes(code)) return `${msg} (${code})`;
      return msg || code || '';
    })
    .filter(Boolean)
    .join('; ');
  return details ? `${label} · ${statusText}: ${details}` : `${label} · ${statusText}`;
}

interface ConfigTargetState {
  pluginId: string;
  sourceId: string;
  pluginName: string;
  pluginDisplayName: string;
  pluginKind: 'host' | 'command';
}

type PendingAppNav =
  | { kind: 'nav'; nav: NavSection }
  | { kind: 'user-context' }
  | { kind: 'project'; project: ProjectHistoryEntry }
  | { kind: 'add-project' };

export interface AppProps {
  apiClient?: ApiClient;
  initialToken?: string | null;
}

export function App({ apiClient: injectedClient, initialToken }: AppProps = {}): ReactElement {
  const initialBootstrapToken = useMemo(() => {
    if (initialToken !== undefined) {
      return { token: initialToken, storageUnavailable: false };
    }
    return initSessionTokenFromLocation();
  }, [initialToken]);

  const [token, setToken] = useState<string | null>(initialBootstrapToken.token);
  const [tokenExpired, setTokenExpired] = useState(false);
  const [storageUnavailable] = useState(initialBootstrapToken.storageUnavailable);

  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;

  const handleUnauthorized = useCallback(() => {
    clearSessionToken();
    tokenRef.current = null;
    setToken(null);
    setTokenExpired(true);
  }, []);

  const apiClient = useMemo(
    () =>
      injectedClient
      ?? createApiClient({
        getToken: () => tokenRef.current,
        onUnauthorized: handleUnauthorized,
      }),
    [injectedClient, handleUnauthorized],
  );

  const [locale, setLocale] = useState<UiLocale>(() => detectBrowserLocale());
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [bootLoading, setBootLoading] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const [targets, setTargets] = useState<TargetAvailabilityEntry[]>([]);
  const [targetsStatusMeta, setTargetsStatusMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [targetsLoaded, setTargetsLoaded] = useState(false);
  const [targetsLoading, setTargetsLoading] = useState(false);

  const [pluginItems, setPluginItems] = useState<PluginCatalogItem[]>([]);
  const [pluginStatus, setPluginStatus] = useState<PluginStatusPayload | undefined>(undefined);
  const [pluginStatusMeta, setPluginStatusMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [loadedPluginsContextKey, setLoadedPluginsContextKey] = useState<string | null>(null);
  const [pluginsLoadError, setPluginsLoadError] = useState<string | null>(null);
  const [pluginsLoading, setPluginsLoading] = useState(false);

  const [sources, setSources] = useState<SourceStatusEntry[]>([]);
  const [sourcesStatusMeta, setSourcesStatusMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [primarySourceId, setPrimarySourceId] = useState<string | undefined>(undefined);
  const [sourcesLoading, setSourcesLoading] = useState(false);

  const [activeNav, setActiveNav] = useState<NavSection>('explore');
  const [selectedUnavailable, setSelectedUnavailable] = useState<ProjectHistoryEntry | null>(null);
  const [drawerPluginId, setDrawerPluginId] = useState<string | null>(null);
  const [configTarget, setConfigTarget] = useState<ConfigTargetState | null>(null);
  const [configDirty, setConfigDirty] = useState(false);
  const [configBusy, setConfigBusy] = useState(false);
  const [configResetKey, setConfigResetKey] = useState(0);
  const [profilesDirty, setProfilesDirty] = useState(false);
  const [profilesBusy, setProfilesBusy] = useState(false);
  const [profilesResetKey, setProfilesResetKey] = useState(0);
  const [pendingAppNav, setPendingAppNav] = useState<PendingAppNav | null>(null);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [pendingOp, setPendingOp] = useState<PendingOperationSpec | null>(null);
  const [quitOpen, setQuitOpen] = useState(false);
  const [sessionState, setSessionState] = useState<'active' | 'stopping' | 'stopped'>('active');
  const [toast, setToast] = useState<string | null>(null);
  const [warningCode, setWarningCode] = useState<string | null>(null);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const bootstrapRef = useRef<BootstrapResponse | null>(bootstrap);
  bootstrapRef.current = bootstrap;
  const latestLocaleRef = useRef<UiLocale>(locale);
  latestLocaleRef.current = locale;
  const controllers = useRef<ReturnType<typeof createAppControllers> | null>(null);

  const rawActiveContext: ActiveWorkContextRef = bootstrap?.activeContext ?? 'user';
  const activeContextProjectRoot = rawActiveContext === 'user' ? null : rawActiveContext.projectRoot;
  const activeContext: ActiveWorkContextRef = useMemo(
    () => (activeContextProjectRoot === null ? 'user' : { kind: 'project', projectRoot: activeContextProjectRoot }),
    [activeContextProjectRoot],
  );
  const latestActiveContextRef = useRef<ActiveWorkContextRef>(activeContext);
  latestActiveContextRef.current = activeContext;

  const m = getMessages(locale);
  const cm = getConfigMessages(locale);
  const pm = getProfileMessages(locale);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2800);
  }, []);

  useEffect(() => {
    // Each effect lifetime owns its controllers, including StrictMode replay.
    const current = createAppControllers(() => Boolean(tokenRef.current && bootstrapRef.current));
    controllers.current = current;
    return () => {
      controllers.current = null;
      for (const controller of Object.values(current)) controller.dispose();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Load bootstrap when token is present
  const loadBootstrap = useCallback(async (signal?: AbortSignal) => {
    const current = controllers.current;
    if (!current) return;
    setBootLoading(true);
    setBootError(null);
    try {
      const data = await apiClient.getBootstrap(signal);
      if (signal?.aborted || controllers.current !== current) return;
      latestActiveContextRef.current = data.activeContext;
      setBootstrap(data);
      if (current.locale.getMutationSeq() === 0) {
        const nextLocale = data.uiState.locale ?? detectBrowserLocale();
        latestLocaleRef.current = nextLocale;
        setLocale(nextLocale);
      }
      if (data.warning === 'uiStateNotSaved' || data.warning === 'allProjectsPinned') {
        setWarningCode(data.warning);
      }
    } catch (err) {
      if (signal?.aborted || controllers.current !== current) return;
      if (err instanceof ApiClientError && err.status === 401) {
        return;
      }
      setBootError(err instanceof ApiClientError ? err.code : 'requestFailed');
    } finally {
      if (!signal?.aborted && controllers.current === current) setBootLoading(false);
    }
  }, [apiClient]);

  useEffect(() => {
    if (!token || sessionState === 'stopped') return;
    const controller = new AbortController();
    void loadBootstrap(controller.signal);
    return () => controller.abort();
  }, [token, sessionState, loadBootstrap]);

  const loadTargets = useCallback(async (signal?: AbortSignal) => {
    await controllers.current?.targets.run((requestSignal) => {
      setTargetsLoading(true);
      return apiClient.getTargets({ context: 'user' }, requestSignal);
    }, {
      signal,
      onSuccess: (receipt) => {
        if (receipt.result.data.availability !== undefined) {
          setTargets(receipt.result.data.availability);
        } else if (receipt.result.status === 'success' || receipt.result.status === 'partial') {
          setTargets([]);
        }
        setTargetsStatusMeta({
          status: receipt.result.status,
          diagnostics: receipt.result.diagnostics ?? [],
        });
      },
      onError: (err) => {
        if (err instanceof ApiClientError && err.status === 401) return;
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        const msg = code === 'writeInProgress'
          ? getMessages(latestLocaleRef.current).errWriteInProgress
          : getMessages(latestLocaleRef.current).errRequestFailed;
        setTargetsStatusMeta({
          status: 'failed',
          diagnostics: [{ code, severity: 'error', message: msg }],
        });
      },
      onSettled: () => {
        setTargetsLoaded(true);
        setTargetsLoading(false);
      },
    });
  }, [apiClient]);

  const loadPlugins = useCallback(async (signal?: AbortSignal) => {
    const requestContext = latestActiveContextRef.current;
    const requestContextKey = requestContext === 'user' ? 'user' : `project:${requestContext.projectRoot}`;
    const requestLocale = latestLocaleRef.current;
    const stillSelected = () => {
      const current = latestActiveContextRef.current;
      const key = current === 'user' ? 'user' : `project:${current.projectRoot}`;
      return requestLocale === latestLocaleRef.current && requestContextKey === key;
    };
    await controllers.current?.plugins.run((requestSignal) => {
      setPluginsLoading(true);
      setPluginsLoadError(null);
      return apiClient.getPlugins(contextRefToQuery(requestContext), requestLocale, requestSignal);
    }, {
      signal,
      onSuccess: (res) => {
        if (!stillSelected()) return;
        setPluginItems(res.list.result.data.items ?? []);
        setPluginStatus(res.status.result.data);
        setPluginStatusMeta({
          status: res.status.result.status,
          diagnostics: res.status.result.diagnostics ?? [],
        });
        setLoadedPluginsContextKey(requestContextKey);
        setPluginsLoadError(null);
      },
      onError: (err) => {
        if (stillSelected()) setPluginsLoadError(err instanceof ApiClientError ? err.code : 'requestFailed');
      },
      onSettled: () => setPluginsLoading(false),
    });
  }, [apiClient]);

  const loadSources = useCallback(async (signal?: AbortSignal) => {
    await controllers.current?.sources.run((requestSignal) => {
      setSourcesLoading(true);
      return apiClient.getSources(requestSignal);
    }, {
      signal,
      onSuccess: (res) => {
        if (res.result.data.sources !== undefined) {
          setSources(res.result.data.sources);
        } else if (res.result.status === 'success' || res.result.status === 'partial') {
          setSources([]);
        }
        if (
          res.result.data.primarySourceId !== undefined
          || res.result.status === 'success'
          || res.result.status === 'partial'
        ) {
          setPrimarySourceId(res.result.data.primarySourceId);
        }
        setSourcesStatusMeta({
          status: res.result.status,
          diagnostics: res.result.diagnostics ?? [],
        });
      },
      onError: (err) => {
        if (err instanceof ApiClientError && err.status === 401) return;
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        const msg = code === 'writeInProgress'
          ? getMessages(latestLocaleRef.current).errWriteInProgress
          : getMessages(latestLocaleRef.current).errRequestFailed;
        setSourcesStatusMeta({
          status: 'failed',
          diagnostics: [{ code, severity: 'error', message: msg }],
        });
      },
      onSettled: () => setSourcesLoading(false),
    });
  }, [apiClient]);

  useEffect(() => {
    if (!bootstrap || sessionState === 'stopped') return;
    const controller = new AbortController();
    void loadTargets(controller.signal);
    void loadSources(controller.signal);
    return () => controller.abort();
  }, [bootstrap !== null, sessionState, loadTargets, loadSources]);

  useEffect(() => {
    if (!bootstrap || sessionState === 'stopped') return;
    const controller = new AbortController();
    void loadPlugins(controller.signal);
    return () => controller.abort();
  }, [bootstrap !== null, activeContextProjectRoot, locale, sessionState, loadPlugins]);

  const activeScope: 'user' | 'project' = activeContext === 'user' ? 'user' : 'project';
  const activeContextKey = activeContext === 'user' ? 'user' : `project:${activeContext.projectRoot}`;
  const pluginsContextStale = loadedPluginsContextKey !== activeContextKey;
  const effectivePluginItems = pluginsContextStale ? [] : pluginItems;
  const effectivePluginStatus = pluginsContextStale ? undefined : pluginStatus;
  const effectivePluginStatusMeta = pluginsContextStale ? undefined : pluginStatusMeta;

  const pluginStatusUnreadable = useMemo(
    () => isPluginStatusUnreadable(effectivePluginStatus, effectivePluginStatusMeta),
    [effectivePluginStatus, effectivePluginStatusMeta],
  );

  const pluginSummaries = useMemo(
    () => buildPluginSummaries(effectivePluginItems, effectivePluginStatus, activeScope, effectivePluginStatusMeta),
    [effectivePluginItems, effectivePluginStatus, activeScope, effectivePluginStatusMeta],
  );

  const drawerSummary = useMemo(
    () => (drawerPluginId ? pluginSummaries.find((s) => s.item.pluginId === drawerPluginId) ?? null : null),
    [drawerPluginId, pluginSummaries],
  );

  // Set inert on shell while right drawer is open (WCAG 2.2 AA)
  useEffect(() => {
    const el = shellRef.current as (HTMLDivElement & { inert: boolean }) | null;
    if (!el) return;
    el.inert = Boolean(drawerSummary);
  }, [drawerSummary]);

  const applySnapshot = useCallback((snapshot: UiStateSnapshot): void => {
    latestActiveContextRef.current = snapshot.activeContext;
    setBootstrap((prev) => (prev ? { ...prev, ...snapshot } : prev));
    if (snapshot.warning === 'uiStateNotSaved') {
      setWarningCode('uiStateNotSaved');
    }
    if (snapshot.warning === 'allProjectsPinned') {
      setWarningCode('allProjectsPinned');
    }
  }, []);

  const handleConfigBusy = useCallback((busy: boolean) => {
    setConfigBusy(busy);
    void controllers.current?.locale.setWriteBusy('config', busy);
  }, []);
  const handleOperationBusy = useCallback((busy: boolean) => {
    void controllers.current?.locale.setWriteBusy('operation', busy);
  }, []);
  const handleOnboardingBusy = useCallback((busy: boolean) => (
    controllers.current?.locale.setWriteBusy('onboarding', busy)
  ), []);
  const handleAgentsBusy = useCallback((busy: boolean) => {
    void controllers.current?.locale.setWriteBusy('agents', busy);
  }, []);
  const handleProfilesBusy = useCallback((busy: boolean) => {
    setProfilesBusy(busy);
    void controllers.current?.locale.setWriteBusy('profiles', busy);
  }, []);

  async function handleToggleLocale(): Promise<void> {
    const next: UiLocale = locale === 'zh-CN' ? 'en' : 'zh-CN';
    const controller = controllers.current?.locale;
    controller?.markLocalChange(next);
    latestLocaleRef.current = next;
    setLocale(next);
    await controller?.flush((target) => apiClient.patchUiState({ locale: target }), applySnapshot);
  }

  async function performSelectUserContext(): Promise<void> {
    setSelectedUnavailable(null);
    setConfigTarget(null);
    setConfigDirty(false);
    setDrawerPluginId(null);
    try {
      const snapshot = await apiClient.patchUiState({ lastActiveContext: 'user' });
      applySnapshot(snapshot);
    } catch {
      showToast(m.errRequestFailed);
    }
  }

  async function performSelectProject(project: ProjectHistoryEntry): Promise<void> {
    setConfigTarget(null);
    setConfigDirty(false);
    setDrawerPluginId(null);
    if (project.availability !== 'ready') {
      setSelectedUnavailable(project);
      return;
    }
    setSelectedUnavailable(null);
    try {
      const snapshot = await apiClient.patchUiState({
        lastActiveContext: { kind: 'project', projectRoot: project.projectRoot },
      });
      applySnapshot(snapshot);
    } catch {
      showToast(m.errRequestFailed);
    }
  }

  function guardConfigLeave(action: PendingAppNav): void {
    if (configTarget) {
      if (configBusy) return;
      if (configDirty) {
        setPendingAppNav(action);
        return;
      }
    }
    if (activeNav === 'profiles') {
      if (profilesBusy) return;
      if (profilesDirty) {
        setPendingAppNav(action);
        return;
      }
    }
    executeAppNav(action);
  }

  function executeAppNav(action: PendingAppNav): void {
    if (action.kind === 'nav') {
      setActiveNav(action.nav);
      setConfigTarget(null);
      setConfigDirty(false);
      setProfilesDirty(false);
      setSelectedUnavailable(null);
    } else if (action.kind === 'user-context') {
      void performSelectUserContext();
    } else if (action.kind === 'project') {
      void performSelectProject(action.project);
    } else if (action.kind === 'add-project') {
      setAddProjectOpen(true);
    }
  }

  function handleSelectUserContext(): void {
    guardConfigLeave({ kind: 'user-context' });
  }

  function handleSelectProject(project: ProjectHistoryEntry): void {
    guardConfigLeave({ kind: 'project', project });
  }

  async function handleTogglePinProject(project: ProjectHistoryEntry): Promise<void> {
    try {
      const snapshot = await apiClient.pinProject(project.projectRoot, !project.pinned);
      applySnapshot(snapshot);
    } catch {
      showToast(m.errRequestFailed);
    }
  }

  async function handleRemoveProjectRecord(project: ProjectHistoryEntry): Promise<void> {
    try {
      const snapshot = await apiClient.removeProjectRecord(project.projectRoot);
      if (selectedUnavailable?.projectRoot === project.projectRoot) {
        setSelectedUnavailable(null);
      }
      applySnapshot(snapshot);
    } catch {
      showToast(m.errRequestFailed);
    }
  }

  function openLifecycleOp(op: PendingOperationSpec): void {
    setPendingOp(op);
  }

  function handleInstallPlugin(summary: PluginSummaryView, explicitScope?: 'user' | 'project'): void {
    const scope = summary.kind === 'command' ? 'user' : (explicitScope ?? activeScope);
    const scopeText = scope === 'project' ? m.scopeProject : m.scopeUser;
    openLifecycleOp({
      kind: 'lifecycle',
      title: m.confirmInstallTitle,
      summary: `${summary.displayName} (${summary.item.pluginId}) · ${scopeText}`,
      request: {
        action: 'install',
        plugins: [summary.item.pluginId],
        scope,
        ...contextRefToQuery(activeContext),
      },
    });
  }

  function handleUpdatePlugin(summary: PluginSummaryView): void {
    openLifecycleOp({
      kind: 'lifecycle',
      title: m.confirmUpdateTitle,
      summary: `${summary.displayName} (${summary.item.pluginId})`,
      request: {
        action: 'sync',
        plugins: [summary.item.pluginId],
        refresh: true,
        ...contextRefToQuery(activeContext),
      },
    });
  }

  function handleRetryPlugin(summary: PluginSummaryView, retryTargets?: PlatformTarget[]): void {
    const targetList = retryTargets ?? summary.retryableTargets;
    openLifecycleOp({
      kind: 'lifecycle',
      title: m.confirmSyncTitle,
      summary: `${summary.displayName} (${summary.item.pluginId})`,
      request: {
        action: 'sync',
        plugins: [summary.item.pluginId],
        ...(targetList.length > 0 ? { targets: targetList } : {}),
        ...contextRefToQuery(activeContext),
      },
    });
  }

  function handleRemovePlugin(summary: PluginSummaryView, scope: 'user' | 'project'): void {
    const scopeText = scope === 'project' ? m.removeFromProject : m.removeFromUser;
    openLifecycleOp({
      kind: 'lifecycle',
      title: m.confirmRemoveTitle,
      summary: `${summary.displayName} · ${scopeText}`,
      request: {
        action: 'remove',
        plugins: [summary.item.pluginId],
        scope,
        ...contextRefToQuery(activeContext),
      },
    });
  }

  function handleSyncAll(): void {
    openLifecycleOp({
      kind: 'lifecycle',
      title: m.confirmSyncTitle,
      summary: activeScope === 'project' ? m.scopeProject : m.scopeUser,
      request: {
        action: 'sync',
        ...contextRefToQuery(activeContext),
      },
    });
  }

  function handleSourceMutation(req: SourceMutationRequest): void {
    openLifecycleOp({
      kind: 'source',
      title: m.confirmSourceTitle,
      summary: `${req.action} · ${req.id}`,
      request: req,
    });
  }

  async function handleCopyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      showToast(m.copied);
    } catch {
      showToast(text);
    }
  }

  async function handleConfirmQuit(): Promise<void> {
    setQuitOpen(false);
    setSessionState('stopping');
    try {
      await apiClient.shutdownSession();
      clearSessionToken();
      setSessionState('stopped');
    } catch {
      setSessionState('stopped');
    }
  }

  function handleSubmitToken(nextToken: string): void {
    saveSessionToken(nextToken);
    tokenRef.current = nextToken;
    setTokenExpired(false);
    setToken(nextToken);
  }

  if (sessionState === 'stopped') {
    return (
      <main className={styles.centerScreen}>
        <div className={styles.centerCard}>
          <h1 className={styles.centerTitle}>{m.sessionStoppedTitle}</h1>
          <p className={styles.centerDesc}>{m.sessionStoppedDesc}</p>
        </div>
      </main>
    );
  }

  if (sessionState === 'stopping') {
    return (
      <main className={styles.centerScreen}>
        <div className={styles.centerCard}>
          <p className={styles.centerDesc}>{m.sessionStopping}</p>
        </div>
      </main>
    );
  }

  if (!token) {
    return (
      <TokenGate
        mode={tokenExpired ? 'expired' : 'missing'}
        locale={locale}
        onToggleLocale={() => void handleToggleLocale()}
        onSubmitToken={handleSubmitToken}
      />
    );
  }

  if (!bootstrap && bootLoading) {
    return (
      <main className={styles.centerScreen}>
        <div className={styles.centerCard}>
          <p className={styles.centerDesc}>{m.loadingConsole}</p>
        </div>
      </main>
    );
  }

  if (!bootstrap && bootError) {
    return (
      <main className={styles.centerScreen}>
        <div className={styles.centerCard}>
          <h1 className={styles.centerTitle}>{m.errRequestFailed}</h1>
          <button type="button" className="btn btn-primary" onClick={() => void loadBootstrap()}>
            {m.refresh}
          </button>
        </div>
      </main>
    );
  }

  if (bootstrap && !bootstrap.uiState.onboardingDismissed && !targetsLoaded) {
    return (
      <main className={styles.centerScreen}>
        <div className={styles.centerCard}>
          <p className={styles.centerDesc}>{m.onboardDetecting}</p>
        </div>
      </main>
    );
  }

  const targetsHasError =
    targetsStatusMeta?.status === 'blocked' || targetsStatusMeta?.status === 'failed';
  const hasSavedTargets = targets.some((t) => t.selected);
  const showOnboarding = Boolean(
    bootstrap
      && !bootstrap.uiState.onboardingDismissed
      && targetsLoaded
      && !targetsHasError
      && !hasSavedTargets,
  );

  if (showOnboarding) {
    return (
      <OnboardingFlow
        locale={locale}
        targets={targets}
        targetsLoading={targetsLoading}
        recommendedPlugins={effectivePluginItems}
        apiClient={apiClient}
        onToggleLocale={() => void handleToggleLocale()}
        onBusyChange={handleOnboardingBusy}
        onCompleted={async () => {
          await handleOnboardingBusy(false);
          await loadBootstrap();
          await loadTargets();
          await loadPlugins();
        }}
      />
    );
  }

  const activeProject = activeContext === 'user'
    ? null
    : bootstrap?.projects.find((p) => p.projectRoot === activeContext.projectRoot) ?? null;
  const contextLabel = activeProject ? activeProject.label : m.allProjects;

  const installedSummaries = pluginSummaries.filter((s) => s.installedInActiveScope);
  const hasInstalledUpdates = installedSummaries.some((s) => s.visualState === 'update-available');
  const hasInstalledAttention = pluginStatusUnreadable
    || Boolean(pluginsLoadError)
    || installedSummaries.some((s) => s.visualState === 'attention');

  const liveConfigDisplayName = configTarget
    ? (pluginSummaries.find((s) => s.item.pluginId === configTarget.pluginId)?.displayName
        ?? configTarget.pluginDisplayName)
    : '';

  const warningMessage =
    warningCode === 'allProjectsPinned'
      ? m.errAllProjectsPinned
      : warningCode === 'uiStateNotSaved'
        ? m.errUiStateNotSaved
        : null;

  const targetsDiagnosticNotice = formatReadReceiptDiagnostic(targetsStatusMeta, m.agentsTitle, m);
  const sourcesDiagnosticNotice = formatReadReceiptDiagnostic(sourcesStatusMeta, m.sourcesTitle, m);

  return (
    <>
      <div ref={shellRef} className={styles.shell}>
        <Sidebar
          locale={locale}
          activeNav={activeNav}
          activeContext={activeContext}
          selectedUnavailableProject={selectedUnavailable}
          projects={bootstrap?.projects ?? []}
          hasInstalledUpdates={hasInstalledUpdates}
          hasInstalledAttention={hasInstalledAttention}
          onSelectNav={(nav) => guardConfigLeave({ kind: 'nav', nav })}
          onSelectUserContext={handleSelectUserContext}
          onSelectProject={handleSelectProject}
          onTogglePinProject={(project) => void handleTogglePinProject(project)}
          onRemoveProjectRecord={(project) => void handleRemoveProjectRecord(project)}
          onOpenAddProject={() => guardConfigLeave({ kind: 'add-project' })}
          onToggleLocale={() => void handleToggleLocale()}
          onRequestQuit={() => setQuitOpen(true)}
        />

        <main className={styles.canvas}>
          {storageUnavailable ? (
            <div className={styles.topNotice}>
              <div className="notice-line notice-line-warn">
                <span className="notice-line-text">{m.storageFallbackNotice}</span>
              </div>
            </div>
          ) : null}

          {warningMessage ? (
            <div className={styles.topNotice}>
              <div className="notice-line notice-line-warn" role="status">
                <span className="notice-line-text">{warningMessage}</span>
                <button
                  type="button"
                  className="notice-action"
                  onClick={() => setWarningCode(null)}
                >
                  {m.close}
                </button>
              </div>
            </div>
          ) : null}

          {targetsDiagnosticNotice ? (
            <div className={styles.topNotice}>
              <div
                className={`notice-line ${targetsStatusMeta?.status === 'failed' ? 'notice-line-danger' : 'notice-line-warn'}`}
                role="alert"
              >
                <span className="notice-line-main">
                  <span className="status-dot status-dot-warn" aria-hidden="true" />
                  <span className="notice-line-text">{targetsDiagnosticNotice}</span>
                </span>
                <button
                  type="button"
                  className="notice-action"
                  onClick={() => void loadTargets()}
                >
                  {m.refresh}
                </button>
              </div>
            </div>
          ) : null}

          {sourcesDiagnosticNotice ? (
            <div className={styles.topNotice}>
              <div
                className={`notice-line ${sourcesStatusMeta?.status === 'failed' ? 'notice-line-danger' : 'notice-line-warn'}`}
                role="alert"
              >
                <span className="notice-line-main">
                  <span className="status-dot status-dot-warn" aria-hidden="true" />
                  <span className="notice-line-text">{sourcesDiagnosticNotice}</span>
                </span>
                <button
                  type="button"
                  className="notice-action"
                  onClick={() => void loadSources()}
                >
                  {m.refresh}
                </button>
              </div>
            </div>
          ) : null}

          {selectedUnavailable ? (
            <section className={styles.unavailableWrap}>
              <h1 className={styles.centerTitle}>{m.projectUnavailableTitle}</h1>
              <p className={styles.unavailablePath}>{selectedUnavailable.projectRoot}</p>
              <p className={styles.centerDesc}>
                {selectedUnavailable.availability === 'missing'
                  ? m.projectMissingDesc
                  : m.projectNotRepoDesc}
              </p>
              <div className={styles.unavailableActions}>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void handleRemoveProjectRecord(selectedUnavailable)}
                >
                  {m.removeProjectRecord}
                </button>
                <button
                  type="button"
                  className="btn btn-soft"
                  onClick={() => void handleSelectUserContext()}
                >
                  {m.backToAllProjects}
                </button>
              </div>
            </section>
          ) : configTarget ? (
            <ConfigWorkspace
              pluginId={configTarget.pluginId}
              sourceId={configTarget.sourceId}
              pluginName={configTarget.pluginName}
              pluginDisplayName={liveConfigDisplayName}
              pluginKind={configTarget.pluginKind}
              activeContext={activeContext}
              locale={locale}
              apiClient={apiClient}
              targets={targets}
              onBack={() => {
                setConfigTarget(null);
                setConfigDirty(false);
              }}
              onSaved={() => showToast(getMessages(latestLocaleRef.current).outcomeSuccess)}
              onRefreshPlugins={async () => {
                await loadPlugins();
              }}
              onDirtyChange={setConfigDirty}
              onBusyChange={handleConfigBusy}
              resetSignal={configResetKey}
            />
          ) : activeNav === 'explore' || activeNav === 'installed' ? (
            <PluginsGridView
              mode={activeNav}
              locale={locale}
              contextLabel={contextLabel}
              summaries={pluginSummaries}
              loading={pluginsLoading || (pluginsContextStale && !pluginsLoadError)}
              loadError={pluginsLoadError}
              hasNoTargets={targetsLoaded && !targetsHasError && !hasSavedTargets}
              statusUnreadable={pluginStatusUnreadable}
              statusDiagnostics={effectivePluginStatusMeta?.diagnostics ?? []}
              onRefreshStatus={() => void loadPlugins()}
              onOpenDetail={(summary) => setDrawerPluginId(summary.item.pluginId)}
              onInstall={(summary) => handleInstallPlugin(summary)}
              onUpdate={(summary) => handleUpdatePlugin(summary)}
              onRetry={(summary) => handleRetryPlugin(summary)}
              onSyncAll={handleSyncAll}
              onGoExplore={() => setActiveNav('explore')}
              onGoAgents={() => setActiveNav('agents')}
            />
          ) : activeNav === 'agents' ? (
            <AgentsView
              locale={locale}
              targets={targets}
              loading={targetsLoading}
              apiClient={apiClient}
              onBusyChange={handleAgentsBusy}
              onTargetsUpdated={async () => {
                await loadTargets();
                await loadPlugins();
              }}
              onRequestSync={handleSyncAll}
            />
          ) : activeNav === 'profiles' ? (
            <ProfilesView
              activeContext={activeContext}
              locale={locale}
              apiClient={apiClient}
              targets={targets}
              pluginSummaries={pluginSummaries}
              sources={sources}
              resetSignal={profilesResetKey}
              onRefreshAll={async () => {
                await Promise.all([loadPlugins(), loadSources(), loadTargets()]);
              }}
              onDirtyChange={setProfilesDirty}
              onBusyChange={handleProfilesBusy}
              showToast={showToast}
            />
          ) : (
            <SourcesView
              locale={locale}
              activeContext={activeContext}
              apiClient={apiClient}
              sources={sources}
              primarySourceId={primarySourceId}
              loading={sourcesLoading}
              onRequestSourceMutation={handleSourceMutation}
              onCopyText={(cmd) => void handleCopyText(cmd)}
            />
          )}
        </main>
      </div>

      <PluginDetailDrawer
        summary={drawerSummary}
        activeContext={activeContext}
        locale={locale}
        apiClient={apiClient}
        onClose={() => setDrawerPluginId(null)}
        onOpenConfig={(summary) => {
          setDrawerPluginId(null);
          setConfigTarget({
            pluginId: summary.item.pluginId,
            sourceId: summary.item.sourceId,
            pluginName: summary.item.name,
            pluginDisplayName: summary.displayName,
            pluginKind: summary.kind,
          });
        }}
        onInstallScope={(summary, scope) => handleInstallPlugin(summary, scope)}
        onRemoveScope={(summary, scope) => handleRemovePlugin(summary, scope)}
        onUpdate={(summary) => handleUpdatePlugin(summary)}
        onRetryTargets={(summary, retryTargets) => handleRetryPlugin(summary, retryTargets)}
        onCopyText={(cmd) => void handleCopyText(cmd)}
      />

      <AddProjectModal
        open={addProjectOpen}
        initialDir={bootstrap?.cwd ?? '/'}
        locale={locale}
        apiClient={apiClient}
        onClose={() => setAddProjectOpen(false)}
        onProjectAdded={(snapshot) => {
          setSelectedUnavailable(null);
          setConfigTarget(null);
          applySnapshot(snapshot);
        }}
      />

      <OperationModal
        operation={pendingOp}
        locale={locale}
        apiClient={apiClient}
        onClose={() => setPendingOp(null)}
        onCompleted={async () => {
          await Promise.all([loadPlugins(), loadSources(), loadTargets()]);
        }}
        onRetryTargets={(next) => setPendingOp(next)}
        onExecutingChange={handleOperationBusy}
      />

      <ModalDialog
        open={Boolean(pendingAppNav)}
        title={!configTarget && activeNav === 'profiles' ? pm.editorLeaveTitle : cm.dirtySwitchTitle}
        closeLabel={cm.close}
        onClose={() => setPendingAppNav(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setPendingAppNav(null)}
            >
              {!configTarget && activeNav === 'profiles' ? pm.editorLeaveStay : cm.dirtySwitchStay}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                const nav = pendingAppNav;
                setPendingAppNav(null);
                if (!nav) return;
                setConfigDirty(false);
                setConfigResetKey((k) => k + 1);
                setProfilesDirty(false);
                setProfilesResetKey((k) => k + 1);
                executeAppNav(nav);
              }}
            >
              {!configTarget && activeNav === 'profiles' ? pm.editorLeaveDiscard : cm.dirtySwitchDiscard}
            </button>
          </>
        }
      >
        <p className="modal-copy">
          {!configTarget && activeNav === 'profiles' ? pm.editorLeaveDesc : cm.dirtySwitchDesc}
        </p>
      </ModalDialog>

      <ModalDialog
        open={quitOpen}
        title={m.quitConfirmTitle}
        closeLabel={m.close}
        onClose={() => setQuitOpen(false)}
        footer={
          <>
            <button type="button" className="btn btn-quiet" onClick={() => setQuitOpen(false)}>
              {m.cancel}
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void handleConfirmQuit()}>
              {m.quitConfirmAction}
            </button>
          </>
        }
      >
        <p className="modal-copy">{m.quitConfirmDesc}</p>
      </ModalDialog>

      {toast ? (
        <div className="toast-region" aria-live="polite" aria-atomic="true">
          <div className="toast-msg" role="status">{toast}</div>
        </div>
      ) : null}
    </>
  );
}
