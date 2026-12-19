import { vi } from 'vitest';

import { setEmbeddedPluginsRootOverrideForTests } from '../../src/utils/paths.js';
import { setProcessLockTestHooksForTests } from '../../src/utils/process-lock.js';
import { setTestPathFenceHookForTests } from '../../src/utils/test-path-fence.js';
import { clearAgentVersionProbeCacheForTests } from '../../src/utils/agent-version.js';
import { resetSourceTestNativeGuards } from '../helpers/native-guard.js';

export function resetSourceStateForTests(): void {
  setEmbeddedPluginsRootOverrideForTests(null);
  setProcessLockTestHooksForTests(undefined);
  setTestPathFenceHookForTests(null);
  clearAgentVersionProbeCacheForTests();
  resetSourceTestNativeGuards();
  vi.unstubAllGlobals();
}
