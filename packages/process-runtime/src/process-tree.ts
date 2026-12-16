export type {
  ProcessTreeDependencies,
  ProcessTreeSentinel,
  ProcessTreeInspectionLease,
  ProcessTreeObservation,
  ProcessTreeDiagnostic,
  ProcessTreeTerminationOptions,
} from './process-tree-types.js';

export { hasOnlyZombieLinuxProcessGroupMembers } from './process-tree-posix-query.js';
export {
  acquireProcessTreeInspectionLease,
  assertProcessTreeInspectionAvailable,
  observeProcessTree,
} from './process-tree-posix-sampler.js';
export { terminateProcessTree } from './process-tree-termination.js';
