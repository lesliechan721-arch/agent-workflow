const STORAGE_KEY = 'aw.ui.sessionToken';

let memoryToken: string | null = null;
let storageUnavailable = false;

export interface TokenBootstrapResult {
  token: string | null;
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

export function initSessionTokenFromLocation(): TokenBootstrapResult {
  const fromHash = extractTokenFromHash(window.location.hash);
  if (fromHash) {
    saveSessionToken(fromHash);
    const cleanUrl = `${window.location.pathname}${window.location.search}`;
    try {
      window.history.replaceState(window.history.state, '', cleanUrl);
    } catch {
      // Ignore history errors in restricted environments.
    }
    return { token: fromHash, storageUnavailable };
  }
  const existing = getSessionToken();
  return { token: existing, storageUnavailable };
}
