import { createHash } from 'node:crypto';

import { canonicalizeIdentityValue } from '@lesliechan721/aw-plugin-core/manifest';

import { ApiError } from './request.js';
import { validSuggestions, type CliReceipt } from './ui-contract.js';

export interface SuggestionsCacheOptions {
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

interface Request {
  key: string;
  refresh?: boolean;
  callerSignal: AbortSignal;
  serverAbortSignals: readonly AbortSignal[];
  run: (upstreamSignal: AbortSignal) => Promise<CliReceipt>;
}

interface Flight {
  controller: AbortController;
  waiters: Set<AbortSignal>;
  result: Promise<CliReceipt>;
}

export function suggestionsKey(identity: object): string {
  return createHash('sha256').update(canonicalizeIdentityValue(identity)).digest('hex');
}

function cacheable({ exitCode, result }: CliReceipt): boolean {
  return exitCode === 0 && result.status === 'success' && validSuggestions(result.data);
}

export class SuggestionsSessionCache {
  private readonly entries = new Map<string, { expires: number; receipt: CliReceipt }>();
  private readonly flights = new Map<string, Flight>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private epoch = 0;

  constructor({ now = Date.now, ttlMs = 120_000, maxEntries = 128 }: SuggestionsCacheOptions = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  get size() { return this.entries.size; }
  get writeEpoch() { return this.epoch; }

  invalidateAll(): void {
    this.epoch++;
    this.entries.clear();
    // Existing readers may finish, but new readers must never join a pre-write flight.
    this.flights.clear();
  }

  async getOrRun(input: Request): Promise<CliReceipt> {
    const { key, callerSignal, serverAbortSignals, refresh } = input;
    if (callerSignal.aborted || serverAbortSignals.some(signal => signal.aborted)) throw new ApiError('commandAborted', 503);
    const cached = this.entries.get(key);
    this.entries.delete(key);
    if (!refresh && cached && cached.expires > this.now()) {
      this.entries.set(key, cached);
      return cached.receipt;
    }
    const flight = this.flights.get(key) ?? this.start(input);
    const { waiters, controller } = flight;
    waiters.add(callerSignal);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        waiters.delete(callerSignal);
        if (!waiters.size) {
          if (this.flights.get(key) === flight) this.flights.delete(key);
          controller.abort();
        }
        reject(new ApiError('commandAborted', 503));
      };
      callerSignal.addEventListener('abort', cancel, { once: true });
      flight.result.then(resolve, reject).finally(() => {
        callerSignal.removeEventListener('abort', cancel);
        waiters.delete(callerSignal);
      });
    });
  }

  private start({ key, serverAbortSignals, run }: Request): Flight {
    const startEpoch = this.epoch;
    const controller = new AbortController();
    const stop = () => controller.abort();
    for (const signal of serverAbortSignals) signal.addEventListener('abort', stop, { once: true });
    const result = run(controller.signal).then(receipt => {
      if (controller.signal.aborted) throw new ApiError('commandAborted', 503);
      if (startEpoch === this.epoch && cacheable(receipt)) {
        this.entries.set(key, { receipt, expires: this.now() + this.ttlMs });
        if (this.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
      }
      return receipt;
    }).finally(() => {
      for (const signal of serverAbortSignals) signal.removeEventListener('abort', stop);
      if (this.flights.get(key) === flight) this.flights.delete(key);
    });
    const flight: Flight = { controller, waiters: new Set(), result };
    this.flights.set(key, flight);
    return flight;
  }
}
