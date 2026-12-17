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
import { AddProjectModal } from './features/projects/AddProjectModal.tsx';
import { Sidebar, type NavSection } from './features/sidebar/Sidebar.tsx';
import { SourcesView } from './features/sources/SourcesView.tsx';
import { detectBrowserLocale, getMessages } from './i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  BootstrapResponse,
  CommandStatus,
  Diagnostic,
  PlatformTarget,
  PluginCatalogItem,
  PluginStatusData,
  ProjectHistoryEntry,
  SourceMutationRequest,
  SourceStatusEntry,
  TargetAvailabilityEntry,
  UiLocale,
  UiStateSnapshot,
} from './types.ts';
import {
  buildPluginSummaries,
  isPluginStatusUnreadable,
  type PluginStatusMeta,
  type PluginSummaryView,
} from './utils/pluginStatus.ts';
import styles from './App.module.css';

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
  const [targetsLoaded, setTargetsLoaded] = useState(false);
  const [targetsLoading, setTargetsLoading] = useState(false);

  const [pluginItems, setPluginItems] = useState<PluginCatalogItem[]>([]);
  const [pluginStatus, setPluginStatus] = useState<PluginStatusData | undefined>(undefined);
  const [pluginStatusMeta, setPluginStatusMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [loadedPluginsContextKey, setLoadedPluginsContextKey] = useState<string | null>(null);
  const [pluginsLoadError, setPluginsLoadError] = useState<string | null>(null);
  const [pluginsLoading, setPluginsLoading] = useState(false);

  const [sources, setSources] = useState<SourceStatusEntry[]>([]);
  const [primarySourceId, setPrimarySourceId] = useState<string | undefined>(undefined);
  const [sourcesLoading, setSourcesLoading] = useState(false);

  const [activeNav, setActiveNav] = useState<NavSection>('explore');
  const [selectedUnavailable, setSelectedUnavailable] = useState<ProjectHistoryEntry | null>(null);
  const [drawerPluginId, setDrawerPluginId] = useState<string | null>(null);
  const [configTarget, setConfigTarget] = useState<ConfigTargetState | null>(null);
  const [configDirty, setConfigDirty] = useState(false);
  const [configBusy, setConfigBusy] = useState(false);
  const [configResetKey, setConfigResetKey] = useState(0);
  const [pendingAppNav, setPendingAppNav] = useState<PendingAppNav | null>(null);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [pendingOp, setPendingOp] = useState<PendingOperationSpec | null>(null);
  const [opExecuting, setOpExecuting] = useState(false);
  const [onboardingBusy, setOnboardingBusy] = useState(false);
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
  const localeMutationSeqRef = useRef(0);
  const pendingLocalePersistRef = useRef<UiLocale | null>(null);
  const persistLocaleInFlightRef = useRef(false);
  const persistLocalePromiseRef = useRef<Promise<void> | null>(null);
  const retryLocaleAfterInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const pluginsLoadSeqRef = useRef(0);
  const pluginsAbortRef = useRef<AbortController | null>(null);
  const targetsLoadSeqRef = useRef(0);
  const targetsAbortRef = useRef<AbortController | null>(null);
  const sourcesLoadSeqRef = useRef(0);
  const sourcesAbortRef = useRef<AbortController | null>(null);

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
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      pluginsAbortRef.current?.abort();
      targetsAbortRef.current?.abort();
      sourcesAbortRef.current?.abort();
    };
  }, []);

  // Load bootstrap when token is present
  const loadBootstrap = useCallback(async (signal?: AbortSignal) => {
    const localeSeqBefore = localeMutationSeqRef.current;
    setBootLoading(true);
    setBootError(null);
    try {
      const data = await apiClient.getBootstrap(signal);
      if (signal?.aborted) return;
      latestActiveContextRef.current = data.activeContext;
      setBootstrap(data);
      if (
        localeMutationSeqRef.current === 0
        && localeMutationSeqRef.current === localeSeqBefore
        && pendingLocalePersistRef.current === null
        && !persistLocaleInFlightRef.current
      ) {
        const nextLocale = data.uiState.locale ?? detectBrowserLocale();
        latestLocaleRef.current = nextLocale;
        setLocale(nextLocale);
      }
      if (data.warning === 'uiStateNotSaved' || data.warning === 'allProjectsPinned') {
        setWarningCode(data.warning);
      }
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof ApiClientError && err.status === 401) {
        return;
      }
      setBootError(err instanceof ApiClientError ? err.code : 'requestFailed');
    } finally {
      if (!signal?.aborted) setBootLoading(false);
    }
  }, [apiClient, showToast]);

  useEffect(() => {
    if (!token || sessionState === 'stopped') return;
    const controller = new AbortController();
    void loadBootstrap(controller.signal);
    return () => controller.abort();
  }, [token, sessionState, loadBootstrap]);

  // Async load targets (guarded against out-of-order late responses)
  const loadTargets = useCallback(async (signal?: AbortSignal) => {
    const seq = ++targetsLoadSeqRef.current;
    targetsAbortRef.current?.abort();
    const controller = new AbortController();
    targetsAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    setTargetsLoading(true);
    try {
      const receipt = await apiClient.getTargets({ context: 'user' }, controller.signal);
      if (controller.signal.aborted || seq !== targetsLoadSeqRef.current) return;
      setTargets(receipt.result.data.availability ?? []);
      setTargetsLoaded(true);
    } catch {
      if (!controller.signal.aborted && seq === targetsLoadSeqRef.current) setTargetsLoaded(true);
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      if (seq === targetsLoadSeqRef.current) {
        if (targetsAbortRef.current === controller) targetsAbortRef.current = null;
        if (!controller.signal.aborted) setTargetsLoading(false);
      }
    }
  }, [apiClient]);

  // Async load plugins for active context + locale (guarded by seq + AbortController + latest context/locale)
  const loadPlugins = useCallback(async (signal?: AbortSignal) => {
    const seq = ++pluginsLoadSeqRef.current;
    pluginsAbortRef.current?.abort();
    const controller = new AbortController();
    pluginsAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const requestContext = latestActiveContextRef.current;
    const requestContextKey = requestContext === 'user' ? 'user' : `project:${requestContext.projectRoot}`;
    const requestLocale = latestLocaleRef.current;
    setPluginsLoading(true);
    setPluginsLoadError(null);
    try {
      const res = await apiClient.getPlugins(contextRefToQuery(requestContext), requestLocale, controller.signal);
      const currentContext = latestActiveContextRef.current;
      const currentContextKey = currentContext === 'user' ? 'user' : `project:${currentContext.projectRoot}`;
      if (
        controller.signal.aborted
        || seq !== pluginsLoadSeqRef.current
        || requestLocale !== latestLocaleRef.current
        || requestContextKey !== currentContextKey
      ) {
        return;
      }
      setPluginItems(res.list.result.data.items ?? []);
      setPluginStatus(res.status.result.data);
      setPluginStatusMeta({
        status: res.status.result.status as CommandStatus,
        diagnostics: (res.status.result.diagnostics ?? []) as Diagnostic[],
      });
      setLoadedPluginsContextKey(requestContextKey);
      setPluginsLoadError(null);
    } catch (err) {
      const currentContext = latestActiveContextRef.current;
      const currentContextKey = currentContext === 'user' ? 'user' : `project:${currentContext.projectRoot}`;
      if (
        controller.signal.aborted
        || seq !== pluginsLoadSeqRef.current
        || requestLocale !== latestLocaleRef.current
        || requestContextKey !== currentContextKey
      ) {
        return;
      }
      setPluginsLoadError(err instanceof ApiClientError ? err.code : 'requestFailed');
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      if (seq === pluginsLoadSeqRef.current) {
        if (pluginsAbortRef.current === controller) pluginsAbortRef.current = null;
        if (!controller.signal.aborted) setPluginsLoading(false);
      }
    }
  }, [apiClient]);

  // Async load sources (guarded against out-of-order late responses)
  const loadSources = useCallback(async (signal?: AbortSignal) => {
    const seq = ++sourcesLoadSeqRef.current;
    sourcesAbortRef.current?.abort();
    const controller = new AbortController();
    sourcesAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    setSourcesLoading(true);
    try {
      const res = await apiClient.getSources(controller.signal);
      if (controller.signal.aborted || seq !== sourcesLoadSeqRef.current) return;
      setSources(res.result.data.sources ?? []);
      setPrimarySourceId(res.result.data.primarySourceId);
    } catch {
      // Ignore transient errors
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      if (seq === sourcesLoadSeqRef.current) {
        if (sourcesAbortRef.current === controller) sourcesAbortRef.current = null;
        if (!controller.signal.aborted) setSourcesLoading(false);
      }
    }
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

  const flushPendingLocalePersist = useCallback(async () => {
    if (!mountedRef.current || !tokenRef.current || !bootstrapRef.current) return;
    if (persistLocaleInFlightRef.current) {
      retryLocaleAfterInFlightRef.current = true;
      await persistLocalePromiseRef.current;
      return;
    }
    if (!pendingLocalePersistRef.current) return;

    const run = (async () => {
      persistLocaleInFlightRef.current = true;
      try {
        while (mountedRef.current && tokenRef.current && bootstrapRef.current) {
          const targetLocale = pendingLocalePersistRef.current;
          if (!targetLocale) break;

          pendingLocalePersistRef.current = null;
          retryLocaleAfterInFlightRef.current = false;
          let deferredByWrite = false;
          let persistedOk = false;
          try {
            const snapshot = await apiClient.patchUiState({ locale: targetLocale });
            persistedOk = true;
            if (mountedRef.current) applySnapshot(snapshot);
          } catch (err) {
            if (err instanceof ApiClientError && err.code === 'writeInProgress') {
              deferredByWrite = true;
              if (pendingLocalePersistRef.current === null) {
                pendingLocalePersistRef.current = targetLocale;
              }
            }
            // Locale remains switched in memory even if weak state failed to persist
          }

          if (persistedOk && pendingLocalePersistRef.current === targetLocale) {
            pendingLocalePersistRef.current = null;
          }

          const shouldContinue =
            mountedRef.current
            && pendingLocalePersistRef.current !== null
            && (retryLocaleAfterInFlightRef.current || (!deferredByWrite && pendingLocalePersistRef.current !== targetLocale));
          retryLocaleAfterInFlightRef.current = false;
          if (!shouldContinue) break;
        }
      } finally {
        persistLocaleInFlightRef.current = false;
        retryLocaleAfterInFlightRef.current = false;
        persistLocalePromiseRef.current = null;
      }
    })();

    persistLocalePromiseRef.current = run;
    await run;
  }, [apiClient, applySnapshot]);

  useEffect(() => {
    if (
      !configBusy
      && !opExecuting
      && !onboardingBusy
      && (pendingLocalePersistRef.current !== null || persistLocaleInFlightRef.current)
    ) {
      void flushPendingLocalePersist();
    }
  }, [configBusy, opExecuting, onboardingBusy, flushPendingLocalePersist]);

  async function handleToggleLocale(): Promise<void> {
    const next: UiLocale = locale === 'zh-CN' ? 'en' : 'zh-CN';
    localeMutationSeqRef.current += 1;
    latestLocaleRef.current = next;
    setLocale(next);
    if (tokenRef.current && bootstrapRef.current) {
      pendingLocalePersistRef.current = next;
      await flushPendingLocalePersist();
    }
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
    executeAppNav(action);
  }

  function executeAppNav(action: PendingAppNav): void {
    if (action.kind === 'nav') {
      setActiveNav(action.nav);
      setConfigTarget(null);
      setConfigDirty(false);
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

  const hasSavedTargets = targets.some((t) => t.selected);
  const showOnboarding = Boolean(
    bootstrap
      && !bootstrap.uiState.onboardingDismissed
      && (!targetsLoaded || !hasSavedTargets),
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
        onBusyChange={setOnboardingBusy}
        onCompleted={async () => {
          await flushPendingLocalePersist();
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
              onBusyChange={setConfigBusy}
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
              hasNoTargets={targetsLoaded && !hasSavedTargets}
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
              onTargetsUpdated={async () => {
                await loadTargets();
                await loadPlugins();
                void flushPendingLocalePersist();
              }}
              onRequestSync={handleSyncAll}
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
        onClose={() => {
          setPendingOp(null);
          void flushPendingLocalePersist();
        }}
        onCompleted={async () => {
          await Promise.all([loadPlugins(), loadSources(), loadTargets()]);
          void flushPendingLocalePersist();
        }}
        onRetryTargets={(next) => setPendingOp(next)}
        onExecutingChange={setOpExecuting}
      />

      <ModalDialog
        open={Boolean(pendingAppNav)}
        title={cm.dirtySwitchTitle}
        closeLabel={cm.close}
        onClose={() => setPendingAppNav(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setPendingAppNav(null)}
            >
              {cm.dirtySwitchStay}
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
                executeAppNav(nav);
              }}
            >
              {cm.dirtySwitchDiscard}
            </button>
          </>
        }
      >
        <p className="modal-copy">{cm.dirtySwitchDesc}</p>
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
