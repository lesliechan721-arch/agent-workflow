import { closeSync, constants, openSync, readdirSync, readSync } from 'node:fs';
import { open, readFile, readdir } from 'node:fs/promises';

interface LinuxProcessEntry {
  ppid: number;
  pgid: number;
  state: string;
  startTime: string;
  threadCount?: number;
}

export interface LinuxMarkerScan {
  table: Map<number, LinuxProcessEntry>;
  markerPidsByValue: Map<string, Set<number>>;
  unreadablePids: Set<number>;
}

function processGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ESRCH';
}

function scanFailure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function assertSameStartTime(before: string, after: string): void {
  if (before !== after) {
    throw scanFailure('PROCFS_IDENTITY_CHANGED', 'Linux process identity changed during inspection.');
  }
}

export async function assertLinuxProcfsProcessVisibility(signal: AbortSignal): Promise<void> {
  const mountInfo = await readFile('/proc/self/mountinfo', { encoding: 'utf8', signal });
  const procMounts: string[] = [];
  for (const line of mountInfo.split('\n')) {
    const mountPoint = line.split(' ', 5)[4];
    if (mountPoint === '/proc') procMounts.push(line);
    if (/^\/proc\/[1-9]\d*(?:\/|$)/u.test(mountPoint ?? '')) {
      throw new Error('Linux procfs process entries are overmounted.');
    }
  }
  const [mount, filesystem] = procMounts[0]?.split(' - ') ?? [];
  const [type, , options] = filesystem?.split(' ') ?? [];
  // In particular, hidepid=invisible may silently omit a live group member.
  if (procMounts.length !== 1 || mount?.split(' ')[3] !== '/' || type !== 'proc' || !options ||
    options.split(',').some(option => option.startsWith('hidepid=') && option !== 'hidepid=0' && option !== 'hidepid=off')) {
    throw new Error('Linux procfs process visibility could not be confirmed.');
  }
  const status = await readFile('/proc/self/status', { encoding: 'utf8', signal });
  // A procfs mounted for an ancestor namespace lists an additional PID per level.
  if (/^NSpid:[ \t]+(\d+)$/mu.exec(status)?.[1] !== String(process.pid)) {
    throw new Error('Linux procfs does not describe the current PID namespace.');
  }
}

function readIdentity(text: string, pid: number) {
  // comm can contain spaces, newlines and parentheses. The remaining fields
  // begin with state (field 3); fields 20 and 22 are thread count and start tick.
  const end = text.lastIndexOf(') ');
  const fields = text.slice(end + 2).trim().split(/\s+/u);
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const threadCount = /^\d+$/u.test(fields[17] ?? '') ? Number(fields[17]) : undefined;
  // do_task_stat leaves these initial values when the task is reaped before
  // it can read the signal state. The recorded task state can be older.
  const reapedDuringRead = fields[1] === '0' && fields[2] === '-1' && fields[3] === '-1' && fields[17] === '0';
  if (end < 0 || !text.startsWith(`${pid} (`) || !/^[A-Za-z]$/u.test(fields[0])
    || !Number.isSafeInteger(ppid) || ppid < 0 || !Number.isSafeInteger(pgid) || (pgid < 0 && !reapedDuringRead)
    || ![19, 47, 48].every(index => /^\d+$/u.test(fields[index] ?? ''))) {
    throw scanFailure('PROCFS_INVALID_IDENTITY', 'Invalid Linux process identity.');
  }
  if (reapedDuringRead) return { startTime: fields[19] };
  return { entry: { ppid, pgid, state: fields[0], startTime: fields[19], threadCount },
    envStart: BigInt(fields[47]), envEnd: BigInt(fields[48]) };
}

type Identity = Extract<ReturnType<typeof readIdentity>, { entry: LinuxProcessEntry }>;

function recoverIdentity(pid: number, startTime: string, text?: string): Identity {
  const identity = text === undefined ? undefined : readIdentity(text, pid);
  if (!identity?.entry) throw scanFailure('PROCFS_INVALID_IDENTITY', 'Linux process identity is still unavailable.');
  assertSameStartTime(startTime, identity.entry.startTime);
  return identity;
}

function environmentMatches(
  before: Identity, after: Identity, environment: Buffer | undefined,
  assignments: readonly { marker: string; bytes: Buffer }[],
): string[] | null {
  // A live task may be in exec or losing its address space. A short read,
  // redacted extent or changed bounds cannot establish either marker result.
  if (environment === undefined || before.envStart === 0n || before.envStart !== after.envStart
    || before.envEnd !== after.envEnd || BigInt(environment.length) !== after.envEnd - after.envStart
    || (environment.length > 0 && environment.at(-1) !== 0)) return null;
  const matches: string[] = [];
  for (let start = 0; start < environment.length;) {
    const end = environment.indexOf(0, start);
    const item = environment.subarray(start, end);
    const match = assignments.find(assignment => assignment.bytes.equals(item));
    if (match) matches.push(match.marker);
    start = end + 1;
  }
  return matches;
}

function readStatSync(base: string, buffer: Buffer): string {
  const fd = openSync(`${base}/stat`, 'r');
  try {
    let text = '';
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) return text;
      text += buffer.toString('utf8', 0, n);
    }
  } finally { closeSync(fd); }
}

export async function readLinuxMarkerScan(
  markerName: string, markers: ReadonlySet<string>, signal: AbortSignal, maxBytes: number, proc = '/proc',
  selectedPids?: ReadonlySet<number>, ioMode: 'auto' | 'sync' | 'async' = 'auto',
): Promise<LinuxMarkerScan> {
  signal.throwIfAborted();
  const sync = ioMode === 'auto' ? proc === '/proc' : ioMode === 'sync';
  const result: LinuxMarkerScan = { table: new Map(), markerPidsByValue: new Map(), unreadablePids: new Set() };
  const assignments = [...markers].map(marker => ({ marker, bytes: Buffer.from(`${markerName}=${marker}`) }));
  const pids = selectedPids ? [...selectedPids]
    : (sync ? readdirSync(proc) : await readdir(proc)).filter(name => /^[1-9]\d*$/u.test(name)).map(Number);
  let bytes = 0;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
  });
  // Cancellation can precede the first environment read (or an identity-only scan).
  void aborted.catch(() => {});
  signal.addEventListener('abort', onAbort, { once: true });

  function append(chunks: Buffer[], buffer: Buffer, n: number): void {
    bytes += n;
    if (bytes > maxBytes) throw scanFailure('PROCFS_BYTE_LIMIT', 'Linux process scan exceeded its byte limit.');
    chunks.push(Buffer.from(buffer.subarray(0, n)));
  }

  function unreadable(pid: number, before: Identity): void {
    result.table.set(pid, before.entry);
    result.unreadablePids.add(pid);
  }

  function needsEnvironment(pid: number, before: Identity): boolean {
    if (markers.size && before.entry.state !== 'Z') return true;
    result.table.set(pid, before.entry);
    return false;
  }

  function environmentDenied(error: unknown): boolean {
    signal.throwIfAborted();
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') return true;
    if (processGone(error) || code === 'EIO' || code === 'EFAULT') return false;
    throw error;
  }

  function record(pid: number, before: Identity, after: Identity, chunks?: Buffer[]): void {
    assertSameStartTime(before.entry.startTime, after.entry.startTime);
    result.table.set(pid, after.entry);
    if (after.entry.state === 'Z') return;
    const environment = chunks && (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
    const matches = environmentMatches(before, after, environment, assignments);
    if (!matches) {
      result.unreadablePids.add(pid);
      return;
    }
    for (const marker of matches) {
      const matchingPids = result.markerPidsByValue.get(marker) ?? new Set<number>();
      matchingPids.add(pid);
      result.markerPidsByValue.set(marker, matchingPids);
    }
  }

  // Both readers pin the PID directory through stat, environ and the final
  // identity check. A reused numeric PID cannot redirect either file lookup.
  async function sampleAsync(pid: number, envBuffer: Buffer, expectedStart?: string): Promise<void> {
    const directory = await open(`${proc}/${pid}`, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const base = `/proc/self/fd/${directory.fd}`;
      const readStat = () => readFile(`${base}/stat`, { encoding: 'utf8', signal });
      let recheckedStat = false;
      const stat = async () => {
        const observed = readIdentity(await readStat(), pid);
        if (observed.entry) return observed;
        const identity = recoverIdentity(pid, observed.startTime, recheckedStat ? undefined : await readStat());
        recheckedStat = true;
        return identity;
      };
      const before = await stat();
      if (expectedStart !== undefined) assertSameStartTime(expectedStart, before.entry.startTime);
      if (!needsEnvironment(pid, before)) return;
      let chunks: Buffer[] | undefined = [];
      try {
        const file = await open(`${base}/environ`, 'r');
        try {
          for (;;) {
            signal.throwIfAborted();
            const read = file.read(envBuffer, 0, envBuffer.length, null);
            void read.catch(() => {});
            const { bytesRead } = await Promise.race([read, aborted]);
            if (!bytesRead) break;
            append(chunks, envBuffer, bytesRead);
          }
        } finally { await file.close(); }
      } catch (error) {
        if (environmentDenied(error)) return unreadable(pid, before);
        chunks = undefined;
      }
      let after: Identity;
      try { after = await stat(); }
      catch (error) {
        if (!processGone(error)) throw error;
        // Disappearance after a live sample is not marker evidence.
        return unreadable(pid, before);
      }
      record(pid, before, after, chunks);
    } finally { await directory.close(); }
  }

  function sampleSync(pid: number, statBuffer: Buffer, envBuffer: Buffer): Identity | void {
    const directory = openSync(`${proc}/${pid}`, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const base = `/proc/self/fd/${directory}`;
      let recheckedStat = false;
      const stat = () => {
        const observed = readIdentity(readStatSync(base, statBuffer), pid);
        if (observed.entry) return observed;
        const identity = recoverIdentity(pid, observed.startTime, recheckedStat ? undefined : readStatSync(base, statBuffer));
        recheckedStat = true;
        return identity;
      };
      const before = stat();
      if (!needsEnvironment(pid, before)) return;
      if (before.envStart === 0n && before.envEnd === 0n) return unreadable(pid, before);
      // Avoid a synchronous environ read for a task in uninterruptible sleep.
      if (before.entry.state === 'D') return before;
      let chunks: Buffer[] | undefined = [];
      try {
        const fd = openSync(`${base}/environ`, 'r');
        try {
          for (;;) {
            const n = readSync(fd, envBuffer, 0, envBuffer.length, null);
            if (!n) break;
            append(chunks, envBuffer, n);
          }
        } finally { closeSync(fd); }
      } catch (error) {
        if (environmentDenied(error)) return unreadable(pid, before);
        chunks = undefined;
      }
      let after: Identity;
      try { after = stat(); }
      catch (error) {
        if (!processGone(error)) throw error;
        return unreadable(pid, before);
      }
      record(pid, before, after, chunks);
    } finally { closeSync(directory); }
  }

  async function scanBatches(): Promise<void> {
    const statBuffer = Buffer.allocUnsafe(4_096);
    const envBuffer = Buffer.allocUnsafe(16_384);
    for (let i = 0; i < pids.length; i++) {
      if (i && i % 64 === 0) {
        await new Promise<void>(resolve => setImmediate(resolve));
        signal.throwIfAborted();
      }
      const pid = pids[i];
      let deferred: Identity | void = undefined;
      try {
        deferred = sampleSync(pid, statBuffer, envBuffer);
        if (deferred) await sampleAsync(pid, envBuffer, deferred.entry.startTime);
      } catch (error) {
        if (!processGone(error)) throw error;
        // A live D-state task was already seen before reopening its directory.
        if (deferred) unreadable(pid, deferred);
      }
    }
  }

  let next = 0;
  let failed = false;
  async function worker(): Promise<void> {
    const envBuffer = Buffer.allocUnsafe(16_384);
    while (!failed && next < pids.length) {
      signal.throwIfAborted();
      const pid = pids[next++];
      try { await sampleAsync(pid, envBuffer); }
      catch (error) {
        if (!processGone(error)) { failed = true; throw error; }
      }
    }
  }
  try {
    if (sync) await scanBatches();
    else await Promise.all(Array.from({ length: Math.min(8, pids.length) }, worker));
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  signal.throwIfAborted();
  if (!result.table.has(process.pid)) throw scanFailure('PROCFS_OBSERVER_MISSING', 'Linux observer identity missing.');
  return result;
}
