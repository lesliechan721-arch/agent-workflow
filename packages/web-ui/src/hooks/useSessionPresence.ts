import { useEffect } from 'react';
import { ApiClientError, type ApiClient } from '../api/apiClient.js';

export function useSessionPresence({ openSessionEvents }: Partial<Pick<ApiClient, 'openSessionEvents'>>, active: boolean): void {
  useEffect(() => {
    if (!active || !openSessionEvents) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let delay = 500;

    const connect = async () => {
      try {
        const { body } = await openSessionEvents(signal);
        const reader = body?.getReader();
        if (reader) {
          try {
            while (!signal.aborted && !(await reader.read()).done) {
              // Receiving a heartbeat restores the shortest reconnect interval.
              delay = 500;
            }
          } finally {
            reader.releaseLock();
          }
        }
      } catch (error) {
        if (error instanceof ApiClientError && [401, 403, 503].includes(error.status)) return;
      }
      if (signal.aborted) return;
      timer = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 4000);
    };
    void connect();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, openSessionEvents]);
}
