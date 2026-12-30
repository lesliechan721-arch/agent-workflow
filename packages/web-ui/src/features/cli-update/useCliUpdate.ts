import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiClientError, type ApiClient } from '../../api/apiClient.js';
import { getMessages } from '../../i18n/messages.js';
import type {
  BootstrapResponse, CliUpdateCheckData, OperationProgressFrame, UiCliUpgradeState, UiLocale,
} from '../../types.js';
import { recordProgress } from '../lifecycle/OperationProgressView.js';

type Phase =
  | { kind: 'checking' | 'saving' | 'ready' | 'startup' }
  | { kind: 'running'; rows: OperationProgressFrame[] }
  | { kind: 'disconnected' }
  | { kind: 'failed'; operation: 'save' | 'install'; code: string };

interface Options {
  apiClient: Partial<Pick<ApiClient, 'getCliUpdate' | 'updateCliUpdatePreferences' | 'executeCliUpdate'>>;
  cli: BootstrapResponse['cli'] | undefined;
  locale: UiLocale;
  startupReady: boolean;
  idle: boolean;
}

// Keep only non-sensitive reminder flags across reloads of this console entry.
// A fresh #token URL starts a new entry with empty history state.
function remember(flags: { cliDismissed?: boolean; cliAttempts?: string[] }): void {
  try {
    history.replaceState({ ...history.state, ...flags }, '');
  } catch {
    // In restricted browsers the current page still consumes the startup decision once.
  }
}

export function useCliUpdate({ apiClient, cli, locale, startupReady, idle }: Options) {
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(() => history.state?.cliDismissed === true);
  const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
  const [check, setCheck] = useState<Partial<CliUpdateCheckData>>({});
  const [checkError, setCheckError] = useState<string>();
  const [terminal, setTerminal] = useState<UiCliUpgradeState>();
  const controller = useRef<AbortController | null>(null);
  const runningVersion = cli?.version;
  const upgradeState: UiCliUpgradeState = cli && cli.upgradeState.kind !== 'none'
    ? cli.upgradeState : terminal ?? { kind: 'none' };
  const restart = upgradeState.kind !== 'none';
  const available = !restart && !checkError && check.updateAvailable && check.latestVersion ? check.latestVersion : undefined;
  const running = phase.kind === 'running';

  const refresh = useCallback(async (startup = false) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    if (!apiClient.getCliUpdate) {
      setPhase({ kind: 'ready' });
      return;
    }
    setPhase({ kind: 'checking' });
    try {
      const { result } = await apiClient.getCliUpdate(undefined, signal);
      if (signal.aborted) return;
      const { data, status, diagnostics } = result;
      if (data.upgradeState && data.upgradeState.kind !== 'none') setTerminal(data.upgradeState);
      setCheck(previous => ({ ...data, preferences: data.preferences ?? previous.preferences }));
      setCheckError(status === 'success' ? undefined : diagnostics[0]?.code ?? 'cliCheckFailed');
      setPhase({ kind: startup && status === 'success' ? 'startup' : 'ready' });
    } catch (error) {
      if (signal.aborted) return;
      setCheckError(error instanceof ApiClientError ? error.code : 'cliCheckFailed');
      setPhase({ kind: 'ready' });
    }
  }, [apiClient]);

  useEffect(() => {
    if (!runningVersion) {
      setTerminal(undefined);
      setCheck({});
      setCheckError(undefined);
      setOpen(false);
      return;
    }
    const request = new AbortController();
    controller.current = request;
    setTerminal(undefined);
    setCheck({});
    setCheckError(undefined);
    void refresh(true);
    return () => request.abort();
  }, [runningVersion, refresh]);

  async function save(autoUpdate: boolean) {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || !apiClient.updateCliUpdatePreferences) return;
    setPhase({ kind: 'saving' });
    try {
      const { result } = await apiClient.updateCliUpdatePreferences({ autoUpdate }, signal);
      if (signal.aborted) return;
      if (result.status !== 'success' || result.data.autoUpdate === undefined) {
        setPhase({ kind: 'failed', operation: 'save', code: result.diagnostics[0]?.code ?? 'cliUpdateConfigInvalid' });
        return;
      }
      const preferences = { autoUpdate: result.data.autoUpdate };
      setCheck(previous => ({ ...previous, preferences }));
      setPhase({ kind: 'ready' });
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof ApiClientError ? error.code : 'cliSaveFailed';
      if (code === 'cliRestartRequired') await refresh();
      else setPhase({ kind: 'failed', operation: 'save', code });
    }
  }

  async function execute(trigger: 'auto' | 'manual') {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || !runningVersion || !available || !check.installMethod?.upgradable || !apiClient.executeCliUpdate) return;
    // A reload during a manual write must not replay it as an automatic update either.
    const attempts: string[] = history.state?.cliAttempts ?? [];
    if (!attempts.includes(available)) remember({ cliAttempts: [...attempts, available] });
    setPhase({ kind: 'running', rows: [] });
    function failed(code: string) {
      setPhase(trigger === 'auto' ? { kind: 'ready' } : { kind: 'failed', operation: 'install', code });
    }
    try {
      const { result } = await apiClient.executeCliUpdate({ trigger }, signal, row => {
        if (!signal.aborted) setPhase(previous => previous.kind === 'running'
          ? { kind: 'running', rows: recordProgress(previous.rows, row) } : previous);
      });
      if (signal.aborted) return;
      const { status, data } = result;
      if (data.installMethod) setCheck(previous => ({ ...previous, installMethod: data.installMethod }));
      if (status === 'success' && data.upgraded && data.installedVersion) {
        setTerminal({ kind: 'restart-required', runningVersion, installedVersion: data.installedVersion });
      } else if (status === 'partial' || status === 'success' && data.upgraded !== false) {
        setTerminal({ kind: 'uncertain', runningVersion, targetVersion: data.targetVersion ?? '' });
      } else if (status === 'success') {
        // The disk may have changed while waiting for the write lock.
        await refresh();
        return;
      } else {
        failed(result.diagnostics[0]?.code ?? 'cliUpdateFailed');
        return;
      }
      setOpen(true);
      setPhase({ kind: 'ready' });
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof ApiClientError ? error.code : 'streamDisconnected';
      if (code === 'streamDisconnected') {
        setOpen(true);
        setPhase({ kind: 'disconnected' });
      } else if (code === 'cliRestartRequired' || error instanceof ApiClientError && error.status >= 500) {
        // An exited child can leave the server in maintenance even without a receipt.
        await refresh();
        if (!signal.aborted) failed(code);
      } else failed(code);
    }
  }

  // Only the original check can arm an installation. Consume it even on a busy page.
  useEffect(() => {
    if (phase.kind !== 'startup') return;
    if (!idle || open || !available || check.preferences?.autoUpdate !== true || !check.installMethod?.upgradable
      || check.upgradeState?.kind !== 'none' || check.restartRequired || !apiClient.executeCliUpdate
      || document.querySelector('dialog[open]') || history.state?.cliAttempts?.includes(available)) {
      setPhase({ kind: 'ready' });
    } else if (startupReady) {
      void execute('auto');
    }
  });

  const m = getMessages(locale);
  const notice = upgradeState.kind === 'restart-required' ? m.cliRestart.replace('{version}', upgradeState.installedVersion)
    : upgradeState.kind === 'uncertain' ? m.cliUncertain : undefined;
  const dotTone: 'update' | 'warn' | null = restart ? 'warn' : running || available ? 'update' : null;
  const indicator = upgradeState.kind === 'uncertain' ? m.stateUnconfirmed
    : restart ? m.cliRestartNeeded : running ? m.cliRunning : available ? m.cliAvailable
      : !checkError && check.updateAvailable === false && check.latestVersion ? m.cliUpToDate : undefined;
  return {
    phase, check, checkError, upgradeState, available, notice, indicator, dotTone, running, restart,
    open: open || running, show: () => setOpen(true), close: () => setOpen(false),
    showBanner: restart || Boolean(available && !dismissed && !running),
    dismiss: () => { remember({ cliDismissed: true }); setDismissed(true); },
    refresh: () => refresh(), save: apiClient.updateCliUpdatePreferences && save,
    install: apiClient.executeCliUpdate && (() => execute('manual')),
  };
}

export type CliUpdate = ReturnType<typeof useCliUpdate>;
