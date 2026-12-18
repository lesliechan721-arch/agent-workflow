import { afterEach, beforeEach } from 'vitest';

import {
  createPureTestIsolationContext,
  installNoNetworkFetchGuard,
  restoreFetch,
  type PureTestIsolationContext,
} from '../../../../scripts/test/pure-test-isolation.js';
import {
  setTestPathFenceHookForTests,
  type TestPathFenceCheck,
} from '../../src/utils/test-path-fence.js';
import { installSourceTestNativeGuards } from '../helpers/native-guard.js';
import { resetSourceStateForTests } from './reset-source-state.js';

// Protection boundary for the `pure` Vitest project:
// - Rejects every CLI filesystem read/write routed through `assertTestPathAccess`
//   (`assertTestReadablePath` / `assertTestWritablePath`) immediately via `TestPathFenceError`.
// - Pairs with `createPureTestIsolationContext()` (`PURE_TEST_ENV_KEYS` sentinel home +
//   `afterEach` absence check), no-network `fetch`, and native CLI guards.
// - Does NOT intercept raw `node:fs` / `fs-extra` calls that bypass both `assertTestPathAccess`
//   and the sentinel env paths; files must pass static audit before joining `pureTests`.
function rejectPureTestPathAccess(check: TestPathFenceCheck): never {
  const source = check.source.trim() || 'unknown';
  const lines = [
    `Pure test attempted filesystem ${check.access} via assertTestPathAccess: ${check.path}`,
    `source: ${source}`,
    'reason: tests in the "pure" Vitest project must not touch the filesystem through fenced CLI paths.',
    'recommended fix: remove filesystem access from this pure unit test, or move the file out of pureTests into the "filesystem-isolated" project in packages/cli/vitest.config.ts.',
  ];
  if (check.recommendedFix) {
    lines.push(`caller hint: ${check.recommendedFix}`);
  }
  const error = new Error(lines.join('\n'));
  error.name = 'TestPathFenceError';
  throw error;
}

function installPureTestPathFence(): void {
  setTestPathFenceHookForTests(rejectPureTestPathAccess);
}

let activeContext: PureTestIsolationContext | null = null;
let previousFetch: typeof globalThis.fetch | undefined;

async function teardownActiveContext(): Promise<void> {
  const context = activeContext;
  activeContext = null;
  // Always clear the rejecting path fence and other source test hooks (even if setup failed early).
  resetSourceStateForTests();
  if (!context) {
    return;
  }
  restoreFetch(previousFetch);
  await context.teardown();
}

beforeEach(async () => {
  await teardownActiveContext();
  activeContext = await createPureTestIsolationContext();
  previousFetch = installNoNetworkFetchGuard();
  installPureTestPathFence();
  installSourceTestNativeGuards();
});

afterEach(async () => {
  await teardownActiveContext();
});
