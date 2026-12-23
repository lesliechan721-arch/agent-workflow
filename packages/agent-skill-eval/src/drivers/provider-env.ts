import { envValue } from '../common.js';

// Credential references must not redirect isolated directories, replace the
// executable search path or enable startup hooks.
export function providerEnv(host: NodeJS.ProcessEnv, key: string): string | undefined {
  if (!/^[a-zA-Z_][\w.-]*$/.test(key) ||
    /^(?:__proto__|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR|TMP|TEMP|CLAUDE_CONFIG_DIR|PI_CODING_AGENT_DIR|.*_HOME|XDG_.*)$/i.test(key) ||
    /^(?:PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|ENV|BASH_ENV|SHELLOPTS|ZDOTDIR|NODE_OPTIONS|NODE_PATH|AW_BIN|AW_NATIVE_TOOL_CONTEXT|(?:GIT|LD|DYLD)_.*)$/i.test(key))
    throw new Error('Invalid credential environment variable.');
  const value = envValue(host, process.platform === 'win32' ? key.toUpperCase() : key);
  return typeof value === 'string' && value.trim() ? value : undefined;
}
