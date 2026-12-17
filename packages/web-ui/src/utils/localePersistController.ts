import { ApiClientError } from '../api/apiClient.ts';
import type { UiLocale, UiStateSnapshot } from '../types.ts';

type PersistLocale = (locale: UiLocale) => Promise<UiStateSnapshot>;
type OnSnapshot = (snapshot: UiStateSnapshot) => void;

export class LocalePersistController {
  private readonly activeWriteLocks = new Set<string>();
  private mutationSeq = 0;
  private pending: UiLocale | null = null;
  private inFlight: Promise<void> | null = null;
  private retryRequested = false;
  private disposed = false;
  private handlers?: { persist: PersistLocale; onSnapshot: OnSnapshot };

  constructor(private readonly canPersist: () => boolean = () => true) {}

  getMutationSeq(): number {
    return this.mutationSeq;
  }

  markLocalChange(locale: UiLocale): void {
    if (this.disposed) return;
    this.mutationSeq++;
    this.pending = locale;
  }

  setWriteBusy(lockKey: string, busy: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (busy) {
      this.activeWriteLocks.add(lockKey);
      return Promise.resolve();
    }
    if (!this.activeWriteLocks.delete(lockKey) || this.activeWriteLocks.size || !this.handlers) {
      return Promise.resolve();
    }
    // A release can precede the conflicting response. Join that request and
    // allow one retry even if it has not restored the pending locale yet.
    return this.flush(this.handlers.persist, this.handlers.onSnapshot);
  }

  flush(persist: PersistLocale, onSnapshot: OnSnapshot): Promise<void> {
    if (this.disposed || !this.canPersist()) return Promise.resolve();
    this.handlers = { persist, onSnapshot };
    if (this.inFlight) {
      this.retryRequested = true;
      return this.inFlight;
    }
    if (!this.pending) return Promise.resolve();
    this.inFlight = this.drain();
    return this.inFlight;
  }

  private async write(locale: UiLocale): Promise<'saved' | 'conflict' | 'failed'> {
    const { persist, onSnapshot } = this.handlers!;
    try {
      const snapshot = await persist(locale);
      if (!this.disposed) onSnapshot(snapshot);
      return 'saved';
    } catch (error) {
      // A failed weak-state write never rolls back the local selection.
      return error instanceof ApiClientError && error.code === 'writeInProgress' ? 'conflict' : 'failed';
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending && !this.disposed && this.canPersist()) {
        const target = this.pending;
        this.pending = null;
        this.retryRequested = false;
        const result = await this.write(target);
        if (this.disposed) return;
        if (result === 'conflict') {
          this.pending ??= target;
          if (this.activeWriteLocks.size || !this.retryRequested) return;
        } else if (result === 'saved' && this.pending === target) {
          this.pending = null;
        }
      }
    } finally {
      this.inFlight = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pending = null;
    this.handlers = undefined;
    this.activeWriteLocks.clear();
  }
}
