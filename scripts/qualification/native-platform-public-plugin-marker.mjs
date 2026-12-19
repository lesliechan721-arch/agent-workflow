import { defaultPluginProcessRunner } from '../../packages/cli/dist/src/utils/plugin-scripts.js';
import { createManagedPluginTraceRunner, managedTraceInstalled } from './native-platform-managed-trace.mjs';

// The trace wraps the candidate singleton when enabled; otherwise forward the
// outer qualification marker to managed plugin scripts on the singleton.
if (!managedTraceInstalled) {
  defaultPluginProcessRunner.run = createManagedPluginTraceRunner(defaultPluginProcessRunner.run.bind(defaultPluginProcessRunner));
}
