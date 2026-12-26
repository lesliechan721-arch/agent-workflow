import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import type { SourceRemoteEntry, SourceStatusEntry } from '../../types.ts';
import { runWithConcurrencyLimit } from '../../utils/concurrency.ts';
import { getSourceActiveIdentity, hasSourceUpdate } from '../../utils/sourcePolicy.ts';

export interface SourceUpdate {
  source: SourceStatusEntry;
  remote: SourceRemoteEntry;
}

export function useStartupUpdates(apiClient: ApiClient, sources: SourceStatusEntry[], ready: boolean, project: string | null) {
  const [checked, setChecked] = useState<SourceUpdate[]>();
  const [manual, setManual] = useState(false);
  const [incomplete, setIncomplete] = useState(false);
  const request = useRef<AbortController | null>(null);
  const [epoch, setEpoch] = useState(0);
  const invalidate = useCallback(() => {
    setEpoch(value => value + 1);
    setIncomplete(false);
    request.current?.abort();
    setManual(false);
    setChecked([]);
  }, []);

  useEffect(() => {
    request.current?.abort();
    setManual(false);
    setIncomplete(false);
    setChecked(undefined);
  }, [project]);

  useEffect(() => {
    if (!ready || checked !== undefined) return;
    const controller = new AbortController();
    request.current = controller;
    const enabled = sources.filter(source => manual || source.configuration?.autoCheck !== false);
    void runWithConcurrencyLimit(enabled, 2, async (source, signal) => {
      const receipt = await apiClient.checkSource(source.sourceId, signal);
      if (receipt.result.status !== 'success' && receipt.result.status !== 'partial') return null;
      const remote = receipt.result.data.remote?.find(r => r.sourceId === source.sourceId);
      if (!remote || remote.checked === false) return null;
      if (hasSourceUpdate(source, remote)) return { source, remote };
    }, controller.signal).then(results => {
      if (controller.signal.aborted || request.current !== controller) return;
      setIncomplete(results.some(r => r.error || r.value === null));
      setChecked(results.flatMap(r => r.value ? [r.value] : []));
    });
    return () => controller.abort();
  }, [apiClient, sources, ready, checked, manual, epoch]);

  const matchingUpdates = (entries: SourceStatusEntry[]) => checked?.filter(({ source }) => {
    const latest = entries.find(s => s.sourceId === source.sourceId);
    return getSourceActiveIdentity(latest) === getSourceActiveIdentity(source);
  });
  function activated(sourceId: string) {
    setChecked(previous => previous?.filter(item => item.source.sourceId !== sourceId));
  }
  function checkAll() {
    invalidate();
    setManual(true);
    setChecked(undefined);
  }
  return { epoch, updates: matchingUpdates(sources), matchingUpdates, invalidate, activated, checkAll, incomplete };
}
