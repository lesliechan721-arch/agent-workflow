interface TaskHandlers<T> {
  signal?: AbortSignal;
  onSuccess: (value: T) => void;
  onError?: (error: unknown) => void;
  onSettled?: () => void;
}

export class LatestAsyncTask {
  private sequence = 0;
  private cancel?: () => void;
  private disposed = false;

  async run<T>(
    request: (signal: AbortSignal) => Promise<T>,
    { signal, onSuccess, onError, onSettled }: TaskHandlers<T>,
  ): Promise<void> {
    if (this.disposed) return;
    const sequence = ++this.sequence;
    const cancelPrevious = this.cancel;
    this.cancel = undefined;
    cancelPrevious?.();
    if (signal?.aborted || sequence !== this.sequence) return;

    const controller = new AbortController();
    const isCurrent = () => sequence === this.sequence && !controller.signal.aborted;
    const abort = () => controller.abort();
    const detach = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    this.cancel = () => {
      detach();
      abort();
    };

    try {
      const value = await request(controller.signal);
      if (isCurrent()) onSuccess(value);
    } catch (error) {
      if (isCurrent()) onError?.(error);
    } finally {
      if (sequence === this.sequence) {
        detach();
        this.cancel = undefined;
        if (isCurrent()) onSettled?.();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.sequence++;
    this.cancel?.();
    this.cancel = undefined;
  }
}

export function entityKey(
  entityId: string, projectRoot: string | null, locale: string, layerKey: string | null = null,
): string {
  return JSON.stringify([entityId, projectRoot, locale, layerKey]);
}
