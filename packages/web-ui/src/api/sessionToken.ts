const STORAGE_KEY = 'aw.ui.sessionToken';

let memoryToken: string | null = null;
let pendingRestartedVersion: string | null = null;
let storageUnavailable = false;

export interface TokenBootstrapResult {
  token: string | null;
  restartedVersion: string | null;
  storageUnavailable: boolean;
}

export function extractTokenFromHash(hash: string): string | null {
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!cleaned) return null;
  const params = new URLSearchParams(cleaned);
  const token = params.get('token');
  return token && token.trim().length > 0 ? token.trim() : null;
}

export function parseTokenInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('#token=')) {
    const hashIndex = trimmed.indexOf('#');
    return extractTokenFromHash(trimmed.slice(hashIndex));
  }
  if (/^[\w-]{16,}$/u.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function readStoredToken(): string | null {
  try {
    return window.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    storageUnavailable = true;
    return memoryToken;
  }
}

export function saveSessionToken(token: string): boolean {
  memoryToken = token;
  pendingRestartedVersion = null;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, token);
    storageUnavailable = false;
    return true;
  } catch {
    storageUnavailable = true;
    return false;
  }
}

export function clearSessionToken(): void {
  memoryToken = null;
  pendingRestartedVersion = null;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    storageUnavailable = true;
  }
}

export function getSessionToken(): string | null {
  if (memoryToken) return memoryToken;
  const stored = readStoredToken();
  if (stored) memoryToken = stored;
  return stored;
}

// Renders can be discarded after the hash is stripped. Only a committed
// bootstrap consumes the notification, and it never survives a page reload.
export function consumeRestartedVersion(): string | null {
  const version = pendingRestartedVersion;
  pendingRestartedVersion = null;
  return version;
}

export function initSessionTokenFromLocation(): TokenBootstrapResult {
  const { hash, pathname, search } = window.location;
  const fromHash = extractTokenFromHash(hash);
  const restartedVersion = fromHash ? new URLSearchParams(hash.slice(1)).get('restarted') : null;
  if (fromHash) {
    saveSessionToken(fromHash);
    pendingRestartedVersion = restartedVersion;
  }
  if (hash) {
    try {
      window.history.replaceState(window.history.state, '', pathname + search);
    } catch {
      // Ignore history errors in restricted environments.
    }
  }
  return { token: fromHash ?? getSessionToken(), restartedVersion, storageUnavailable };
}

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

export function buildRestartRedirectUrl(rawUrl: string, currentHostname: string, version: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' || !isLoopback(url.hostname) || !isLoopback(currentHostname)
      || url.username || url.password || !version.trim()) return null;
    const tokens = new URLSearchParams(url.hash.slice(1)).getAll('token');
    if (tokens.length !== 1 || !/^[\w-]+$/u.test(tokens[0])) return null;
    url.hostname = currentHostname;
    return `${url.origin}/#token=${tokens[0]}&restarted=${encodeURIComponent(version)}`;
  } catch {
    return null;
  }
}
