import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import {
  ApiClientError,
  contextRefToQuery,
  createApiClient,
  type ApiClient,
} from './api/apiClient.ts';
import {
  clearSessionToken,
  consumeRestartedVersion,
  initSessionTokenFromLocation,
  saveSessionToken,
} from './api/sessionToken.ts';
import { Icon } from './components/Icons.tsx';
import { ModalDialog } from './components/ModalDialog.tsx';
import { AgentsView } from './features/agents/AgentsView.tsx';
import { TokenGate } from './features/auth/TokenGate.tsx';
import { CliUpdateBanner } from './features/cli-update/CliUpdateBanner.js';
import { CliUpdateModal } from './features/cli-update/CliUpdateModal.js';
import { useCliUpdate } from './features/cli-update/useCliUpdate.js';
import { getConfigMessages } from './features/config/configMessages.ts';
import { Diagnostics, TechnicalDetails, type ResolveIssue } from './features/lifecycle/OperationFeedback.js';
import { hostConfigRecovery } from './features/lifecycle/HostConfigRecoveryCard.js';
import { StartupAttentionModal } from './features/lifecycle/StartupAttentionModal.tsx';
import { attentionSummary, updateSummary } from './features/lifecycle/attention.ts';
import { useStartupUpdates } from './features/lifecycle/useStartupUpdates.ts';
import { OperationProgressModal, type PendingOperationSpec } from './features/lifecycle/OperationProgressModal.tsx';
import { OnboardingFlow } from './features/onboarding/OnboardingFlow.tsx';
import { PluginWorkspacePage, type PluginRoute } from './features/plugins/PluginWorkspacePage.tsx';
import { SyncAllModal } from './features/plugins/SyncAllModal.tsx';
import { PluginsGridView } from './features/plugins/PluginsGridView.tsx';
import { getProfileMessages } from './features/profiles/profileMessages.ts';
import { ProfilesView } from './features/profiles/ProfilesView.tsx';
import { AddProjectModal } from './features/projects/AddProjectModal.tsx';
import { Sidebar, type NavSection } from './features/sidebar/Sidebar.tsx';
import { SourcesView } from './features/sources/SourcesView.tsx';
import { useSessionPresence } from './hooks/useSessionPresence.js';
import { detectBrowserLocale, getMessages } from './i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  BootstrapResponse,
  PluginCatalogItem,
  PluginsOverviewResponse,
  ProjectHistoryEntry,
  RecommendedCliCommand,
  SourceMutationRequest,
  SourceStatusEntry,
  TargetAvailabilityEntry,
  UiLocale,
  UiStateSnapshot,
} from './types.ts';
import { entityKey, LatestAsyncTask } from './utils/latestAsyncTask.ts';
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

function isSessionTransitionAbort(err: unknown): boolean {
  return err instanceof ApiClientError
    && (err.code === 'commandAborted' || err.code === 'cliUpgradeInProgress' || err.code === 'cliRestartInProgress');
}

function readNotice(meta: PluginStatusMeta | undefined, label: string, locale: UiLocale) {
  if (meta?.status !== 'failed' && meta?.status !== 'blocked') return null;
  const m = getMessages(locale);
  const items = meta.diagnostics ?? [];
  return <div className="notice-line-text">
    {label} · {meta.status === 'blocked' ? m.outcomeBlocked : m.outcomeFailed}
    <Diagnostics locale={locale} items={items} />
    <TechnicalDetails locale={locale} value={items} />
  </div>;
}

type PendingAppNav =
  | { kind: 'cli-restart' }
  | { kind: 'plugin'; route: PluginRoute }
  | { kind: 'nav'; nav: NavSection }
  | { kind: 'user-context' }
  | { kind: 'project'; project: ProjectHistoryEntry }
  | { kind: 'remove-project'; project: ProjectHistoryEntry }
  | { kind: 'add-project' };

export interface AppProps {
  apiClient?: ApiClient;
  initialToken?: string | null;
  onNavigate?: (url: string) => void;
}

function workContext(projectRoot: string | null): ActiveWorkContextRef {
  return projectRoot === null ? 'user' : { kind: 'project', projectRoot };
}

export function App({ apiClient: injectedClient, initialToken, onNavigate }: AppProps = {}): ReactElement {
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
  const [bootError, setBootError] = useState<string | null>(null);

  const [targets, setTargets] = useState<TargetAvailabilityEntry[]>([]);
  const [targetsStatusMeta, setTargetsStatusMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [targetsKey, setTargetsKey] = useState<string>();
  const [sourcesKey, setSourcesKey] = useState<string>();
  const [targetsLoading, setTargetsLoading] = useState(false);

  const [pluginItems, setPluginItems] = useState<PluginCatalogItem[]>([]);
  const [pluginStatus, setPluginStatus] = useState<PluginStatusPayload | undefined>(undefined);
  const [pluginStatusMeta, setPluginStatusMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [loadedPluginsContextKey, setLoadedPluginsContextKey] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [pluginsLoadError, setPluginsLoadError] = useState<string | null>(null);
  const [pluginsLoading, setPluginsLoading] = useState(false);

  const [commands, setCommands] = useState<RecommendedCliCommand[]>([]);
  const [sources, setSources] = useState<SourceStatusEntry[]>([]);
  const [sourcesStatusMeta, setSourcesStatusMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [primarySourceId, setPrimarySourceId] = useState<string | undefined>(undefined);
  const [sourcesLoading, setSourcesLoading] = useState(false);

  const [wizard, setWizard] = useState<'auto' | 'open' | 'later'>('auto');
  const [activeNav, setActiveNav] = useState<NavSection>('plugins');
  const [selectedUnavailable, setSelectedUnavailable] = useState<ProjectHistoryEntry | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [route, setRoute] = useState<PluginRoute | null>(null);
  const [configDirty, setConfigDirty] = useState(false);
  const [configBusy, setConfigBusy] = useState(false);
  const [configResetKey, setConfigResetKey] = useState(0);
  const [profilesDirty, setProfilesDirty] = useState(false);
  const [profilesBusy, setProfilesBusy] = useState(false);
  const [profilesResetKey, setProfilesResetKey] = useState(0);
  const [pendingAppNav, setPendingAppNav] = useState<PendingAppNav | null>(null);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [pendingOp, setPendingOp] = useState<PendingOperationSpec | null>(null);
  const [operationBusy, setOperationBusy] = useState(false);
  const [agentsBusy, setAgentsBusy] = useState(false);
  const [quitOpen, setQuitOpen] = useState(false);
  const [sessionState, setSessionState] = useState<'starting' | 'active' | 'stopping' | 'stopped'>('starting');
  const [toast, setToast] = useState<{ message: string } | null>(null);
  const [warningCode, setWarningCode] = useState<string | null>(null);

  const bootstrapRef = useRef<BootstrapResponse | null>(bootstrap);
  bootstrapRef.current = bootstrap;
  const latestLocaleRef = useRef<UiLocale>(locale);
  latestLocaleRef.current = locale;
  const abortedReadsRef = useRef({ targets: false, sources: false, plugins: false });
  const wasCliUpgradeRunningRef = useRef(false);
  const controllers = useRef<ReturnType<typeof createAppControllers> | null>(null);

  const activeContextProjectRoot = bootstrap?.activeProjectRoot ?? null;
  const activeContext = useMemo(() => workContext(activeContextProjectRoot), [activeContextProjectRoot]);
  const [profileRevision, refreshProfile] = useState(0);
  const [activeProfileName, setActiveProfileName] = useState<string>();
  useEffect(() => {
    setActiveProfileName(undefined);
    if (!route || sessionState !== 'active') return;
    const controller = new AbortController();
    void (async () => {
      try {
        const { result } = await apiClient.listProfiles(contextRefToQuery(activeContext), locale, controller.signal);
        if (controller.signal.aborted || result.status !== 'success') return;
        const profile = result.data.profiles.find(item => item.active);
        if (profile && profile.status !== 'invalid') setActiveProfileName(profile.name);
      } catch {
        // An unavailable profile must never prevent local configuration recovery.
      }
    })();
    return () => controller.abort();
  }, [route, sessionState, apiClient, activeContext, locale, profileRevision]);
  const latestActiveContextRef = useRef<ActiveWorkContextRef>(activeContext);
  latestActiveContextRef.current = activeContext;

  const m = getMessages(locale);
  const cm = getConfigMessages(locale);
  const pm = getProfileMessages(locale);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const showToast = useCallback((message: string) => {
    setToast({ message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    // Each effect lifetime owns its controllers, including StrictMode replay.
    const current = createAppControllers(() => Boolean(tokenRef.current && bootstrapRef.current));
    controllers.current = current;
    // Bootstrap and presence start together once the mount effects have settled.
    setSessionState('active');
    return () => {
      controllers.current = null;
      for (const controller of Object.values(current)) controller.dispose();
    };
  }, []);

  useEffect(() => {
    if (!bootstrap || initialToken !== undefined) return;
    const version = consumeRestartedVersion();
    if (version === bootstrap.cli.version) showToast(m.cliRestarted.replace('{version}', version));
  }, [bootstrap, initialToken, m, showToast]);

  // Load bootstrap when token is present
  const loadBootstrap = useCallback(async (signal?: AbortSignal) => {
    const current = controllers.current;
    if (!current) return;
    setBootError(null);
    try {
      const data = await apiClient.getBootstrap(signal);
      if (signal?.aborted || controllers.current !== current) return;
      latestActiveContextRef.current = workContext(data.activeProjectRoot);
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
    }
  }, [apiClient]);

  useEffect(() => {
    if (!token || sessionState !== 'active') return;
    const controller = new AbortController();
    void loadBootstrap(controller.signal);
    return () => controller.abort();
  }, [token, sessionState, loadBootstrap]);

  const agentsKey = entityKey('agents', activeContextProjectRoot, locale);
  const catalogKey = entityKey('sources', activeContextProjectRoot, locale);
  const targetsLoaded = targetsStatusMeta !== undefined;
  const targetsCurrent = agentsKey === targetsKey;
  const sourcesCurrent = catalogKey === sourcesKey;

  const loadTargets = useCallback(async (signal?: AbortSignal) => {
    await controllers.current?.targets.run((requestSignal) => {
      setTargetsLoading(true);
      setTargetsKey(previous => previous === agentsKey ? previous : undefined);
      return apiClient.getTargets({ context: 'user' }, requestSignal);
    }, {
      signal,
      onSuccess: (receipt) => {
        abortedReadsRef.current.targets = false;
        setTargets(receipt.result.data.availability ?? []);
        setTargetsStatusMeta({
          status: receipt.result.status,
          diagnostics: receipt.result.diagnostics ?? [],
        });
      },
      onError: (err) => {
        if (err instanceof ApiClientError && err.status === 401) return;
        if (isSessionTransitionAbort(err)) {
          abortedReadsRef.current.targets = true;
          return;
        }
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        const msg = code === 'writeInProgress'
          ? getMessages(latestLocaleRef.current).errWriteInProgress
          : getMessages(latestLocaleRef.current).errRequestFailed;
        setTargets([]);
        setTargetsStatusMeta({
          status: 'failed',
          diagnostics: [{ code, severity: 'error', message: msg }],
        });
      },
      onSettled: () => {
        setTargetsKey(agentsKey);
        setTargetsLoading(false);
      },
    });
  }, [apiClient, agentsKey]);

  const loadPlugins = useCallback(async (signal?: AbortSignal) => {
    let result: PluginsOverviewResponse | undefined;
    const requestContext = latestActiveContextRef.current;
    const requestLocale = latestLocaleRef.current;
    const requestContextKey = entityKey('plugins', requestContext === 'user' ? null : requestContext.projectRoot, requestLocale);
    const stillSelected = () => {
      const ctx = latestActiveContextRef.current;
      return requestContextKey === entityKey('plugins', ctx === 'user' ? null : ctx.projectRoot, latestLocaleRef.current);
    };
    await controllers.current?.plugins.run((requestSignal) => {
      setPluginsLoading(true);
      setPluginsLoadError(null);
      return apiClient.getPlugins(contextRefToQuery(requestContext), requestLocale, requestSignal);
    }, {
      signal,
      onSuccess: (res) => {
        if (!stillSelected()) return;
        abortedReadsRef.current.plugins = false;
        result = res;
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
        if (!stillSelected()) return;
        if (isSessionTransitionAbort(err)) {
          abortedReadsRef.current.plugins = true;
          return;
        }
        setFailedKey(requestContextKey);
        setPluginsLoadError(err instanceof ApiClientError ? err.code : 'requestFailed');
      },
      onSettled: () => setPluginsLoading(false),
    });
    return result;
  }, [apiClient]);

  const loadSources = useCallback(async (signal?: AbortSignal) => {
    let fresh: SourceStatusEntry[] | undefined;
    await controllers.current?.sources.run((requestSignal) => {
      setSourcesLoading(true);
      setSourcesKey(previous => previous === catalogKey ? previous : undefined);
      return apiClient.getSources(requestSignal);
    }, {
      signal,
      onSuccess: (res) => {
        abortedReadsRef.current.sources = false;
        setCommands(res.commands ?? []);
        fresh = res.result.data.sources ?? [];
        setSources(fresh);
        setPrimarySourceId(res.result.data.primarySourceId);
        setSourcesStatusMeta({
          status: res.result.status,
          diagnostics: res.result.diagnostics ?? [],
        });
      },
      onError: (err) => {
        if (err instanceof ApiClientError && err.status === 401) return;
        if (isSessionTransitionAbort(err)) {
          abortedReadsRef.current.sources = true;
          return;
        }
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        const msg = code === 'writeInProgress'
          ? getMessages(latestLocaleRef.current).errWriteInProgress
          : getMessages(latestLocaleRef.current).errRequestFailed;
        setCommands([]);
        setSources([]);
        setPrimarySourceId(undefined);
        setSourcesStatusMeta({
          status: 'failed',
          diagnostics: [{ code, severity: 'error', message: msg }],
        });
      },
      onSettled: () => {
        setSourcesKey(catalogKey);
        setSourcesLoading(false);
      },
    });
    return fresh;
  }, [apiClient, catalogKey]);

  useEffect(() => {
    if (!bootstrap || sessionState !== 'active') return;
    const controller = new AbortController();
    void loadTargets(controller.signal);
    void loadSources(controller.signal);
    return () => controller.abort();
  }, [bootstrap !== null, sessionState, loadTargets, loadSources]);

  useEffect(() => {
    if (!bootstrap || sessionState !== 'active') return;
    const controller = new AbortController();
    void loadPlugins(controller.signal);
    return () => controller.abort();
  }, [bootstrap !== null, activeContextProjectRoot, locale, sessionState, loadPlugins]);

  const activeScope: 'user' | 'project' = activeContext === 'user' ? 'user' : 'project';
  const activeContextKey = entityKey('plugins', activeContextProjectRoot, locale);
  const currentLoadError = failedKey === activeContextKey ? pluginsLoadError : null;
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

  const pluginDisplayNames = useMemo(
    () => new Map(pluginSummaries.map(p => [p.item.pluginId, p.displayName])),
    [pluginSummaries],
  );

  const { epoch, updates, matchingUpdates, invalidate, activated, checkAll, incomplete } = useStartupUpdates(apiClient, sources, Boolean(
    token && bootstrap && sourcesCurrent && sourcesStatusMeta && sessionState === 'active',
  ), activeContextProjectRoot);
  const attention = attentionSummary(pluginSummaries, pluginStatusUnreadable);
  const hasAttention = !!(updates?.length || attention.upgrades || attention.issues);
  const startupReady = Boolean(bootstrap && targetsLoaded && sourcesCurrent && updates && !pluginsLoading && (!pluginsContextStale || currentLoadError));
  const canPresent = Boolean(startupReady && hasAttention && !pendingOp && !pendingAppNav && !addProjectOpen
    && !route && !syncOpen && !checking && !quitOpen && !selectedUnavailable && activeNav === 'plugins');
  const startupModalOpen = wizard === 'open' || (wizard === 'auto' && canPresent);
  const targetsHasError = targetsStatusMeta?.status === 'blocked' || targetsStatusMeta?.status === 'failed';
  const hasSavedTargets = targets.some((t) => t.selected);
  const showOnboarding = Boolean(bootstrap && !bootstrap.uiState.onboardingDismissed
    && targetsLoaded && !targetsHasError && !hasSavedTargets);
  const dirty = configDirty || profilesDirty;
  const cliUpdate = useCliUpdate({
    apiClient, locale, cli: token && sessionState === 'active' ? bootstrap?.cli : undefined,
    startupReady, dirty, onNavigate,
    idle: !dirty && !configBusy && !profilesBusy && !pendingOp && !startupModalOpen
      && !syncOpen && !addProjectOpen && !quitOpen && !pendingAppNav && !operationBusy && !agentsBusy
      && !checking && !showOnboarding && sessionState === 'active' && Boolean(token),
  });
  useSessionPresence(apiClient, Boolean(token && sessionState === 'active' && !cliUpdate.navigating));

  useEffect(() => {
    const wasRunning = wasCliUpgradeRunningRef.current;
    wasCliUpgradeRunningRef.current = cliUpdate.running;
    if (!wasRunning || cliUpdate.running || cliUpdate.restart || sessionState !== 'active' || !bootstrap) return;
    const pending = abortedReadsRef.current;
    if (pending.targets) {
      pending.targets = false;
      void loadTargets();
    }
    if (pending.sources) {
      pending.sources = false;
      void loadSources();
    }
    if (pending.plugins) {
      pending.plugins = false;
      void loadPlugins();
    }
  }, [cliUpdate.running, cliUpdate.restart, sessionState, bootstrap, loadTargets, loadSources, loadPlugins]);
  useEffect(() => {
    setWizard('auto');
    setChecking(false);
  }, [activeContextProjectRoot]);

  useEffect(() => {
    if (!checking || !updates || pluginsLoading || pluginsContextStale && !currentLoadError) return;
    setChecking(false);
    if (hasAttention) setWizard('auto');
    else showToast(incomplete || currentLoadError ? m.checkIncomplete : m.upToDate);
  }, [checking, updates, pluginsLoading, pluginsContextStale, currentLoadError, hasAttention, incomplete, m, showToast]);

  async function refreshUpdates() {
    const [fresh, entries] = await Promise.all([loadPlugins(), loadSources()]);
    if (!fresh?.list.result.data.items || fresh.list.result.status !== 'success' || !entries) return;
    const summaries = buildPluginSummaries(fresh.list.result.data.items, fresh.status.result.data, activeScope, fresh.status.result);
    return {
      attention: attentionSummary(summaries, isPluginStatusUnreadable(fresh.status.result.data, fresh.status.result)),
      updates: matchingUpdates(entries) ?? [],
    };
  }

  function resolveIssue(issue: ResolveIssue) {
    const { pluginId, code } = issue;
    setWizard('later');
    setSyncOpen(false);
    if ('path' in issue) {
      setPendingOp(hostConfigRecovery(issue, activeContext, locale) ?? null);
      return;
    }
    setPendingOp(null);
    const plugin = pluginSummaries.find(p => p.item.pluginId === pluginId);
    if (!plugin || ['targetsNotConfigured', 'localTargetsRequired', 'noTargetsEnabled', 'targetUnavailable'].includes(code ?? '')) {
      guardConfigLeave({ kind: 'nav', nav: 'agents' });
    } else openPlugin(plugin);
  }

  async function refreshOperation() {
    await Promise.all([loadPlugins(), loadSources(), loadTargets()]);
  }

  const applySnapshot = useCallback((snapshot: UiStateSnapshot): void => {
    latestActiveContextRef.current = workContext(snapshot.activeProjectRoot);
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
    setOperationBusy(busy);
    void controllers.current?.locale.setWriteBusy('operation', busy);
  }, []);
  const handleOnboardingBusy = useCallback((busy: boolean) => (
    controllers.current?.locale.setWriteBusy('onboarding', busy)
  ), []);
  const handleAgentsBusy = useCallback((busy: boolean) => {
    setAgentsBusy(busy);
    void controllers.current?.locale.setWriteBusy('agents', busy);
  }, []);
  const handleProfilesBusy = useCallback((busy: boolean) => {
    setProfilesBusy(busy);
    void controllers.current?.locale.setWriteBusy('profiles', busy);
  }, []);
  const handlePresentWizard = useCallback(() => {
    setWizard((prev) => (prev === 'auto' ? 'open' : prev));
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
    try {
      const snapshot = await apiClient.patchUiState({ activeProjectRoot: null });
      applySnapshot(snapshot);
    } catch {
      showToast(m.errRequestFailed);
    }
  }

  async function performSelectProject(project: ProjectHistoryEntry): Promise<void> {
    if (project.availability !== 'ready') {
      setSelectedUnavailable(project);
      return;
    }
    setSelectedUnavailable(null);
    try {
      const snapshot = await apiClient.patchUiState({
        activeProjectRoot: project.projectRoot,
      });
      applySnapshot(snapshot);
    } catch {
      showToast(m.errRequestFailed);
    }
  }

  function guardConfigLeave(action: PendingAppNav): void {
    if (route) {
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
    if (action.kind === 'cli-restart') {
      void cliUpdate.restartNow?.();
    } else if (action.kind === 'plugin') {
      setRoute(action.route);
      setConfigDirty(false);
    } else if (action.kind === 'nav') {
      setActiveNav(action.nav);
      setRoute(null);
      setConfigDirty(false);
      setProfilesDirty(false);
      setSelectedUnavailable(null);
    } else if (action.kind === 'user-context') {
      void performSelectUserContext();
    } else if (action.kind === 'project') {
      void performSelectProject(action.project);
    } else if (action.kind === 'remove-project') {
      void handleRemoveProjectRecord(action.project);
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

  function openPlugin({ item, kind }: PluginSummaryView, destination: PluginRoute['destination'] = 'overview') {
    guardConfigLeave({ kind: 'plugin', route: {
      pluginId: item.pluginId, pluginName: item.name, sourceId: item.sourceId, pluginKind: kind, destination,
    } });
  }

  function handleSourceMutation(req: SourceMutationRequest): void {
    const change = ({ add: m.sourceAddAction, update: m.sourceUpdateAction, remove: m.sourceRemove, sync: m.sourceSync })[req.action];
    const startup = req.autoCheck === undefined ? '' : ' · ' + (req.autoCheck ? m.sourceStartupOn : m.sourceStartupOff);
    setPendingOp({
      kind: 'source',
      title: m.confirmSourceTitle,
      summary: change + ' · ' + req.id + startup,
      request: req,
    });
  }

  async function handleCopyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      showToast(m.copied);
    } catch {
      showToast(m.copyFailed);
    }
  }

  function handleCliAction(): void {
    cliUpdate.close();
    if (cliUpdate.restartNow) {
      if (dirty) setPendingAppNav({ kind: 'cli-restart' });
      else void cliUpdate.restartNow();
    } else if (dirty) setQuitOpen(true);
    else void handleConfirmQuit();
  }

  function discardDrafts(): void {
    setConfigDirty(false);
    setConfigResetKey(k => k + 1);
    setProfilesDirty(false);
    setProfilesResetKey(k => k + 1);
  }

  async function handleConfirmQuit(): Promise<void> {
    setQuitOpen(false);
    if (dirty) discardDrafts();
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

  if (!bootstrap && !bootError) {
    return (
      <main className={styles.centerScreen}>
        <div className={styles.centerCard}>
          <p className={styles.centerDesc}>{m.loadingConsole}</p>
        </div>
      </main>
    );
  }

  if (!bootstrap) {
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

  const toastRegion = toast && (
    <div className="toast-region" aria-live="polite" aria-atomic="true">
      <div className="toast-msg" role="status">{toast.message}</div>
    </div>
  );

  if (!bootstrap.uiState.onboardingDismissed && !targetsLoaded && !cliUpdate.restart) {
    return (
      <main className={styles.centerScreen}>
        <div className={styles.centerCard}>
          <p className={styles.centerDesc}>{m.onboardDetecting}</p>
        </div>
        {toastRegion}
      </main>
    );
  }

  if (showOnboarding && !cliUpdate.restart) {
    return (
      <>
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
        {toastRegion}
      </>
    );
  }

  const activeProject = activeContext === 'user'
    ? null
    : bootstrap?.projects.find((p) => p.projectRoot === activeContext.projectRoot) ?? null;
  const installedSummaries = pluginSummaries.filter((s) => s.installedInActiveScope);
  const hasInstalledUpdates = installedSummaries.some(s => s.hasUpdate);
  const hasInstalledAttention = pluginStatusUnreadable
    || Boolean(currentLoadError)
    || pluginSummaries.some(s => s.visualState === 'attention');

  const warningMessage =
    warningCode === 'allProjectsPinned'
      ? m.errAllProjectsPinned
      : warningCode === 'uiStateNotSaved'
        ? m.errUiStateNotSaved
        : null;

  const targetsDiagnosticNotice = targetsCurrent && readNotice(targetsStatusMeta, m.agentsTitle, locale);
  const sourcesDiagnosticNotice = sourcesCurrent && readNotice(sourcesStatusMeta, m.sourcesTitle, locale);

  return (
    <>
      <div className={styles.shell}>
        <Sidebar
          cliVersion={bootstrap.cli.version}
          cliUpdate={cliUpdate}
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
          onRemoveProjectRecord={(project) => guardConfigLeave({ kind: 'remove-project', project })}
          onOpenAddProject={() => guardConfigLeave({ kind: 'add-project' })}
          onToggleLocale={() => void handleToggleLocale()}
          onRequestQuit={() => setQuitOpen(true)}
        />

        <main className={styles.canvas}>
          {cliUpdate.showBanner && <div className={styles.topNotice}>
            <CliUpdateBanner update={cliUpdate} locale={locale} onAction={handleCliAction} />
          </div>}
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
                {targetsDiagnosticNotice}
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
                {sourcesDiagnosticNotice}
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
                  {m.backToGlobal}
                </button>
              </div>
            </section>
          ) : route ? (
            <PluginWorkspacePage
              key={JSON.stringify([route.pluginId, activeContextProjectRoot])}
              route={route} summaries={pluginSummaries} project={activeProject?.label}
              loading={pluginsContextStale} loadError={currentLoadError}
              activeContext={activeContext} locale={locale} apiClient={apiClient} targets={targets}
              onBack={() => guardConfigLeave({ kind: 'nav', nav: 'plugins' })}
              onOpen={openPlugin} onCopyText={handleCopyText}
              onOperation={operation => {
                if (route.destination === 'install') setRoute({ ...route, destination: 'overview' });
                setPendingOp(operation);
              }}
              activeProfileName={activeProfileName}
              onSaved={() => {
                refreshProfile(n => n + 1);
                showToast(getMessages(latestLocaleRef.current).outcomeSuccess);
              }}
              onRefreshPlugins={async () => { await loadPlugins(); }}
              onDirtyChange={setConfigDirty} onBusyChange={handleConfigBusy} resetSignal={configResetKey}
            />
          ) : activeNav === 'plugins' ? (
            <PluginsGridView
              key={activeContextKey} activeContext={activeContext} enabledTargets={targets} apiClient={apiClient}
              locale={locale} project={activeProject?.label}
              checking={checking}
              onCheckUpdates={() => {
                setChecking(true);
                setWizard('later');
                checkAll();
                void loadPlugins();
              }}
              updates={wizard === 'later' && canPresent && (
                <div className="notice-line">
                  <span className="notice-line-main"><Icon name="refresh" size="sm" />{updateSummary(locale, updates?.length ?? 0, attention)}</span>
                  <button type="button" className="notice-action" onClick={() => setWizard('open')}>{m.viewUpdates}</button>
                </div>
              )}
              summaries={pluginSummaries}
              loading={pluginsLoading || (pluginsContextStale && !currentLoadError)}
              loadError={currentLoadError}
              hasNoTargets={targetsLoaded && !targetsHasError && !hasSavedTargets}
              statusUnreadable={pluginStatusUnreadable}
              statusDiagnostics={effectivePluginStatusMeta?.diagnostics ?? []}
              onRefreshStatus={() => void loadPlugins()}
              onOpenDetail={openPlugin}
              onOperation={setPendingOp}
              onSyncAll={() => setSyncOpen(true)}
              onGoAgents={() => setActiveNav('agents')}
            />
          ) : activeNav === 'agents' ? (
            <AgentsView
              key={agentsKey}
              locale={locale}
              targets={targetsCurrent ? targets : []}
              pluginDisplayNames={pluginDisplayNames}
              loading={!targetsCurrent || targetsLoading}
              apiClient={apiClient}
              onBusyChange={handleAgentsBusy}
              onTargetsUpdated={async () => {
                await loadTargets();
                await loadPlugins();
              }}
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
              key={catalogKey + ':' + epoch}
              locale={locale}
              initialDir={bootstrap?.cwd}
              commands={sourcesCurrent ? commands : []}
              apiClient={apiClient}
              sources={sourcesCurrent ? sources : []}
              primarySourceId={sourcesCurrent ? primarySourceId : undefined}
              loading={!sourcesCurrent || sourcesLoading}
              onRequestSourceMutation={handleSourceMutation}
              onCopyText={(cmd) => void handleCopyText(cmd)}
            />
          )}
        </main>
      </div>

      {syncOpen && <SyncAllModal pluginDisplayNames={pluginDisplayNames} enabledTargets={targets}
        onResolve={resolveIssue} onRefresh={refreshOperation} updates={updates ?? []} summaries={pluginSummaries} activeContext={activeContext} project={activeProject?.label}
        apiClient={apiClient} locale={locale} onClose={() => setSyncOpen(false)} onExecutingChange={handleOperationBusy}
        onCompleted={async () => { await loadPlugins(); }} />}

      <AddProjectModal
        open={addProjectOpen}
        initialDir={bootstrap?.cwd ?? '/'}
        locale={locale}
        apiClient={apiClient}
        onClose={() => setAddProjectOpen(false)}
        onProjectAdded={(snapshot) => {
          setSelectedUnavailable(null);
          setRoute(null);
          applySnapshot(snapshot);
        }}
      />

      {cliUpdate.open && <CliUpdateModal update={cliUpdate} version={bootstrap.cli.version} locale={locale} onAction={handleCliAction} />}

      {startupModalOpen && !cliUpdate.open && (
        <StartupAttentionModal pluginDisplayNames={pluginDisplayNames} enabledTargets={targets}
          key={activeContextKey} locale={locale} apiClient={apiClient} activeContext={activeContext}
          automatic={wizard === 'auto'} onPresent={handlePresentWizard} onResolve={resolveIssue}
          updates={updates ?? []} attention={attention} onBusyChange={handleOperationBusy}
          onActivated={activated} onRefresh={refreshUpdates} onClose={() => setWizard('later')} />
      )}

      <OperationProgressModal
        pluginDisplayNames={pluginDisplayNames} enabledTargets={targets}
        operation={pendingOp} activeContext={activeContext} onResolve={resolveIssue} onRefresh={refreshOperation}
        onStart={pendingOp?.kind === 'source' || (pendingOp?.kind === 'lifecycle' && pendingOp.request.refresh) ? invalidate : undefined}
        locale={locale}
        apiClient={apiClient}
        onClose={() => setPendingOp(null)}
        onCompleted={async receipt => {
          // Config can be mounted under the overview. Invalidate its saved values
          // after removal or purge, preserving any edits during Agent operations.
          if (route && !configDirty && ['success', 'partial'].includes(receipt.result.status)
            && (pendingOp?.kind === 'custom' || (pendingOp?.kind === 'lifecycle' && pendingOp.request.deleteConfig))) {
            setConfigResetKey(k => k + 1);
          }
          await Promise.all([loadPlugins(), loadSources(), loadTargets()]);
        }}
        onRetryTargets={(next) => setPendingOp(next)}
        onExecutingChange={handleOperationBusy}
      />

      <ModalDialog
        open={Boolean(pendingAppNav)}
        title={!route && activeNav === 'profiles' ? pm.editorLeaveTitle : cm.dirtySwitchTitle}
        closeLabel={cm.close}
        onClose={() => setPendingAppNav(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setPendingAppNav(null)}
            >
              {!route && activeNav === 'profiles' ? pm.editorLeaveStay : cm.dirtySwitchStay}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                const nav = pendingAppNav;
                setPendingAppNav(null);
                if (!nav) return;
                discardDrafts();
                executeAppNav(nav);
              }}
            >
              {!route && activeNav === 'profiles' ? pm.editorLeaveDiscard : cm.dirtySwitchDiscard}
            </button>
          </>
        }
      >
        <p className="modal-copy">
          {!route && activeNav === 'profiles' ? pm.editorLeaveDesc : cm.dirtySwitchDesc}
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
        {dirty && <div className="inline-warn" role="alert">{m.quitDraftWarning}</div>}
      </ModalDialog>

      {toastRegion}
    </>
  );
}
