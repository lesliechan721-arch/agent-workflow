----------------------- MODULE PosixSamplerAndLease -----------------------
(*
  Faithful formal model of the shared POSIX process-tree sampler,
  lease preflight exclusion, deferred delivery ordering, termination
  query freezing & overlapping procfs fresh-authority re-read, and
  runProviderProcess cleanup/lease-release grading-evidence gate:
    - packages/process-runtime/src/process-tree-posix-sampler.ts
      (acquireProcessTreeInspectionLease, preLeaseMarkerQueries,
       deferSamplerDelivery, deliverSamplerIdentity, deliverSamplerMarkers,
       waitForSamplerDelivery, scanSamplerIdentity, runMarkerScan,
       stopObservingPosixState, createProcessTreeObservation)
    - packages/process-runtime/src/process-tree-termination.ts
      (terminatePosixProcessTree: finalSamplerQueries freezing,
       pendingObservations draining, overlappingProcfsQuery re-read)
    - packages/process-runtime/src/process.ts
      (runProviderProcess: startCleanup single-flight, terminationReason ??= reason,
       onFailure -> abort vs close -> complete, cleanupFailure & releaseError
       blocking gradingEvidenceAccepted, guaranteed inspectionLease.release())
*)

EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  Subs,          \* Symmetric set of concurrent observation subscribers, e.g. {s1, s2}
  SamplerMode,   \* "procfs" | "ps"
  MaxQueries     \* Max sampler query generations per kind (e.g. 2)

Symmetry == Permutations(Subs)

IsProcfs == SamplerMode = "procfs"

VARIABLES
  \* ---- Shared PosixProcessSampler state (process-tree-posix-sampler.ts:200-220) ----
  idQueryId,         \* 0..MaxQueries: current/latest identity query generation
  idInFlight,        \* BOOLEAN: sampler.identityInFlight !== undefined
  idDelivering,      \* BOOLEAN: sampler.identityDelivering === true
  idFailed,          \* BOOLEAN: sampler.identityFailure !== undefined
  idPending,         \* SUBSET Subs: subscribers still awaiting delivery of current idQueryId

  mkQueryId,         \* 0..MaxQueries: current/latest marker query generation
  mkInFlight,        \* BOOLEAN: sampler.markerInFlight !== undefined
  mkDelivering,      \* BOOLEAN: sampler.markerDelivering === true
  mkFailed,          \* BOOLEAN: sampler.markerFailure !== undefined
  mkQueried,         \* SUBSET Subs: sampler.markerInFlightMarkers (procfs subscribed set at launch)
  mkPending,         \* SUBSET Subs: subscribers still awaiting delivery of current mkQueryId

  \* ---- Per-subscriber ObservationState & runProviderProcess lifecycle ----
  subPhase,          \* [Subs -> {"unborn", "leased", "observing", "term_drain",
                     \*           "term_snap2", "releasing", "done_ok", "done_err"}]
  leaseReleased,     \* [Subs -> BOOLEAN]: inspectionLease.release() completed
  leaseReleaseErr,   \* [Subs -> BOOLEAN]: inspectionLease.release() threw
  preLeaseMkId,      \* [Subs -> 0..MaxQueries]: preLeaseMarkerQueries.get(lease) (live until subscribe)
  excludedMkId,      \* [Subs -> 0..MaxQueries]: state.excludedInitialMarkerQuery (live until query ends)
  initFreshPending,  \* [Subs -> BOOLEAN]: state.initialFreshMarkerRead in flight
  initProcfsPending, \* [Subs -> BOOLEAN]: state.initialProcfsMarkerDelivery in flight
  preFreshIdId,      \* [Subs -> 0..MaxQueries]: state.preFreshIdentityQuery
  inSampler,         \* [Subs -> BOOLEAN]: state \in sampler.states
  disposed,          \* [Subs -> BOOLEAN]: state.disposed
  frozenIdId,        \* [Subs -> -1..MaxQueries]: -1 = not frozen; 0 = frozen empty; >0 = frozen idQueryId
  frozenMkId,        \* [Subs -> -1..MaxQueries]: -1 = not frozen; 0 = frozen empty; >0 = frozen mkQueryId
  overlapAtTerm,     \* [Subs -> BOOLEAN]: overlappingProcfsQuery at terminatePosixProcessTree entry
  obsFailed,         \* [Subs -> BOOLEAN]: state.failure !== undefined
  cleanupFailed,     \* [Subs -> BOOLEAN]: cleanupFailure !== null in runProviderProcess
  termReason,        \* [Subs -> {"none", "complete", "abort"}]
  gradingAccepted,   \* [Subs -> BOOLEAN]: resolved ProcessResult.gradingEvidenceAccepted

  \* ---- Ghost safety observers ----
  deliveredPreLeaseOrUnqueried, \* Delivered pre-lease or unqueried procfs marker scan
  deliveredAfterDispose,        \* Mutated subscriber state after disposed=TRUE
  signaledStaleProcfsOverlap,   \* Signaled after overlapping procfs query without fresh snap2
  acceptedGradingOnFailure,     \* Resolved gradingAccepted=TRUE despite obsFailed/cleanupFailed/leaseReleaseErr
  reasonOverwritten,            \* Changed non-"none" terminationReason to another reason
  exitedWithoutRelease          \* Reached done_ok/done_err without releasing acquired lease

vars == <<
  idQueryId, idInFlight, idDelivering, idFailed, idPending,
  mkQueryId, mkInFlight, mkDelivering, mkFailed, mkQueried, mkPending,
  subPhase, leaseReleased, leaseReleaseErr,
  preLeaseMkId, excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
  inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
  obsFailed, cleanupFailed, termReason, gradingAccepted,
  deliveredPreLeaseOrUnqueried, deliveredAfterDispose,
  signaledStaleProcfsOverlap, acceptedGradingOnFailure,
  reasonOverwritten, exitedWithoutRelease
>>

samplerVars == <<
  idQueryId, idInFlight, idDelivering, idFailed, idPending,
  mkQueryId, mkInFlight, mkDelivering, mkFailed, mkQueried, mkPending
>>

ghostVars == <<
  deliveredPreLeaseOrUnqueried, deliveredAfterDispose,
  signaledStaleProcfsOverlap, acceptedGradingOnFailure,
  reasonOverwritten, exitedWithoutRelease
>>

Init ==
  /\ idQueryId = 0
  /\ idInFlight = FALSE
  /\ idDelivering = FALSE
  /\ idFailed = FALSE
  /\ idPending = {}
  /\ mkQueryId = 0
  /\ mkInFlight = FALSE
  /\ mkDelivering = FALSE
  /\ mkFailed = FALSE
  /\ mkQueried = {}
  /\ mkPending = {}
  /\ subPhase = [u \in Subs |-> "unborn"]
  /\ leaseReleased = [u \in Subs |-> FALSE]
  /\ leaseReleaseErr = [u \in Subs |-> FALSE]
  /\ preLeaseMkId = [u \in Subs |-> 0]
  /\ excludedMkId = [u \in Subs |-> 0]
  /\ initFreshPending = [u \in Subs |-> FALSE]
  /\ initProcfsPending = [u \in Subs |-> FALSE]
  /\ preFreshIdId = [u \in Subs |-> 0]
  /\ inSampler = [u \in Subs |-> FALSE]
  /\ disposed = [u \in Subs |-> FALSE]
  /\ frozenIdId = [u \in Subs |-> -1]
  /\ frozenMkId = [u \in Subs |-> -1]
  /\ overlapAtTerm = [u \in Subs |-> FALSE]
  /\ obsFailed = [u \in Subs |-> FALSE]
  /\ cleanupFailed = [u \in Subs |-> FALSE]
  /\ termReason = [u \in Subs |-> "none"]
  /\ gradingAccepted = [u \in Subs |-> FALSE]
  /\ deliveredPreLeaseOrUnqueried = FALSE
  /\ deliveredAfterDispose = FALSE
  /\ signaledStaleProcfsOverlap = FALSE
  /\ acceptedGradingOnFailure = FALSE
  /\ reasonOverwritten = FALSE
  /\ exitedWithoutRelease = FALSE

(* ==================== 1. LEASE ACQUISITION & OBSERVATION SUBSCRIPTION ==================== *)

\* process-tree-posix-sampler.ts:183-190 acquireProcessTreeInspectionLease
\* Records preLeaseMarkerQueries if a marker scan is already in flight when preflight succeeds.
AcquireLease(u) ==
  /\ subPhase[u] = "unborn"
  /\ subPhase' = [subPhase EXCEPT ![u] = "leased"]
  /\ preLeaseMkId' = [preLeaseMkId EXCEPT ![u] = IF mkInFlight THEN mkQueryId ELSE 0]
  /\ UNCHANGED <<samplerVars, leaseReleased, leaseReleaseErr, excludedMkId,
                 initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

\* process-tree-posix-sampler.ts:542-655 createProcessTreeObservation (periodic verified-observed)
SubscribeObservation(u) ==
  /\ subPhase[u] = "leased"
  /\ LET beforeLease == preLeaseMkId[u]
         mkGen == IF mkInFlight THEN mkQueryId ELSE 0
         \* sampler.ts:597-601 exclude pre-lease, already-delivering, or procfs unqueried marker scan
         excl == mkGen # 0 /\ (mkGen = beforeLease \/ mkDelivering \/ (IsProcfs /\ u \notin mkQueried))
         \* sampler.ts:604 lateIdentity joins an already-delivering identity query explicitly
         lateId == idInFlight /\ idDelivering
         startsId == ~idInFlight /\ idQueryId < MaxQueries
         nextIdQ == IF startsId THEN idQueryId + 1 ELSE idQueryId
         startsMk == ~excl /\ ~mkInFlight /\ mkQueryId < MaxQueries
         nextMkQ == IF startsMk THEN mkQueryId + 1 ELSE mkQueryId
         waitForGroup == IsProcfs
     IN /\ subPhase' = [subPhase EXCEPT ![u] = "observing"]
        /\ inSampler' = [inSampler EXCEPT ![u] = TRUE]
        /\ excludedMkId' = [excludedMkId EXCEPT ![u] = IF excl THEN mkGen ELSE 0]
        /\ initFreshPending' = [initFreshPending EXCEPT ![u] = excl]
        /\ initProcfsPending' = [initProcfsPending EXCEPT ![u] = (~excl /\ waitForGroup /\ (startsMk \/ mkInFlight))]
        /\ preFreshIdId' = [preFreshIdId EXCEPT ![u] = IF excl /\ ~waitForGroup /\ idInFlight THEN idQueryId ELSE 0]
        /\ idQueryId' = nextIdQ
        /\ idInFlight' = (idInFlight \/ startsId)
        /\ idPending' = IF lateId THEN idPending \cup {u} ELSE idPending
        /\ mkQueryId' = nextMkQ
        /\ mkInFlight' = (mkInFlight \/ startsMk)
        /\ mkQueried' = IF startsMk THEN {w \in Subs : (inSampler[w] /\ ~disposed[w] /\ frozenMkId[w] = -1) \/ w = u}
                        ELSE mkQueried
        /\ UNCHANGED <<idDelivering, idFailed, mkDelivering, mkFailed, mkPending,
                       leaseReleased, leaseReleaseErr, preLeaseMkId,
                       disposed, frozenIdId, frozenMkId, overlapAtTerm,
                       obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

\* Subscriber completes its independent initialFreshMarkerRead (sampler.ts:612-615)
CompleteInitialFreshRead(u, failed) ==
  /\ initFreshPending[u]
  /\ failed \in {FALSE, TRUE}
  /\ initFreshPending' = [initFreshPending EXCEPT ![u] = FALSE]
  /\ preFreshIdId' = [preFreshIdId EXCEPT ![u] = 0]
  /\ IF ~disposed[u] /\ failed THEN
       /\ obsFailed' = [obsFailed EXCEPT ![u] = TRUE]
       \* onFailure -> startCleanup('abort') latches terminationReason if not yet set
       /\ termReason' = [termReason EXCEPT ![u] = IF @ = "none" THEN "abort" ELSE @]
     ELSE
       UNCHANGED <<obsFailed, termReason>>
  /\ UNCHANGED <<samplerVars, subPhase, leaseReleased, leaseReleaseErr,
                 preLeaseMkId, excludedMkId, initProcfsPending,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 cleanupFailed, gradingAccepted, ghostVars>>

(* ==================== 2. SHARED SAMPLER IDENTITY & MARKER QUERIES ==================== *)

\* Periodic sampler starts a new identity scan (sampler.ts:377-415)
SamplerStartIdentity ==
  /\ ~idInFlight /\ idQueryId < MaxQueries
  /\ \E u \in Subs : inSampler[u] /\ frozenIdId[u] = -1
  /\ idQueryId' = idQueryId + 1
  /\ idInFlight' = TRUE
  /\ idDelivering' = FALSE
  /\ idFailed' = FALSE
  /\ idPending' = {}
  /\ UNCHANGED <<mkQueryId, mkInFlight, mkDelivering, mkFailed, mkQueried, mkPending,
                 subPhase, leaseReleased, leaseReleaseErr, preLeaseMkId,
                 excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

\* Identity scan finishes query and enters delivery phase (sampler.ts:409-418)
SamplerIdentityReady(failed) ==
  /\ idInFlight /\ ~idDelivering
  /\ failed \in {FALSE, TRUE}
  /\ idDelivering' = TRUE
  /\ idFailed' = failed
  /\ idPending' = {u \in Subs : inSampler[u] /\ ~disposed[u]
                                /\ (frozenIdId[u] = -1 \/ frozenIdId[u] = idQueryId)}
  /\ UNCHANGED <<idQueryId, idInFlight, mkQueryId, mkInFlight, mkDelivering, mkFailed,
                 mkQueried, mkPending, subPhase, leaseReleased, leaseReleaseErr,
                 preLeaseMkId, excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

\* Deliver identity result to one subscriber u (honoring deferSamplerDelivery ordering!)
\* (sampler.ts:318-334)
SamplerDeliverIdentityTo(u, violationFound) ==
  /\ idDelivering /\ u \in idPending
  /\ violationFound \in {FALSE, TRUE}
  /\ (idFailed => ~violationFound) \* Canonicalize: idFailed already implies failure
  /\ LET bypassDefer == (idQueryId = preFreshIdId[u]) \/ (idFailed /\ IsProcfs)
         blockedByInit == ~bypassDefer /\ (initFreshPending[u] \/ initProcfsPending[u])
     IN /\ ~blockedByInit
        /\ idPending' = idPending \ {u}
        /\ IF ~disposed[u] THEN
             LET failed == idFailed \/ violationFound
             IN /\ obsFailed' = [obsFailed EXCEPT ![u] = @ \/ failed]
                /\ termReason' = [termReason EXCEPT ![u] = IF failed /\ @ = "none" THEN "abort" ELSE @]
                /\ UNCHANGED deliveredAfterDispose
           ELSE
             \* sampler.ts:272,329 checks if (!state.disposed) before applying!
             /\ UNCHANGED <<obsFailed, termReason, deliveredAfterDispose>>
  /\ UNCHANGED <<idQueryId, idInFlight, idDelivering, idFailed,
                 mkQueryId, mkInFlight, mkDelivering, mkFailed, mkQueried, mkPending,
                 subPhase, leaseReleased, leaseReleaseErr, preLeaseMkId,
                 excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 cleanupFailed, gradingAccepted, deliveredPreLeaseOrUnqueried,
                 signaledStaleProcfsOverlap, acceptedGradingOnFailure,
                 reasonOverwritten, exitedWithoutRelease>>

\* Finish identity query once all pending deliveries complete (sampler.ts:419-424)
SamplerFinishIdentity ==
  /\ idInFlight /\ idDelivering /\ idPending = {}
  /\ idInFlight' = FALSE
  /\ idDelivering' = FALSE
  /\ idFailed' = FALSE
  /\ preFreshIdId' = [u \in Subs |-> IF preFreshIdId[u] = idQueryId THEN 0 ELSE preFreshIdId[u]]
  /\ UNCHANGED <<idQueryId, idPending, mkQueryId, mkInFlight, mkDelivering, mkFailed,
                 mkQueried, mkPending, subPhase, leaseReleased, leaseReleaseErr,
                 preLeaseMkId, excludedMkId, initFreshPending, initProcfsPending,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

\* Periodic sampler starts a new marker scan (sampler.ts:417-452)
SamplerStartMarker ==
  /\ ~mkInFlight /\ mkQueryId < MaxQueries
  /\ LET targets == {u \in Subs : inSampler[u] /\ ~disposed[u] /\ frozenMkId[u] = -1}
     IN /\ targets # {}
        /\ mkQueryId' = mkQueryId + 1
        /\ mkInFlight' = TRUE
        /\ mkDelivering' = FALSE
        /\ mkFailed' = FALSE
        /\ mkQueried' = targets
        /\ mkPending' = {}
  /\ UNCHANGED <<idQueryId, idInFlight, idDelivering, idFailed, idPending,
                 subPhase, leaseReleased, leaseReleaseErr, preLeaseMkId,
                 excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

\* Marker scan finishes query and selects eligible subscribers (sampler.ts:338-367)
SamplerMarkerReady(failed) ==
  /\ mkInFlight /\ ~mkDelivering
  /\ failed \in {FALSE, TRUE}
  /\ mkDelivering' = TRUE
  /\ mkFailed' = failed
  /\ mkPending' = {u \in Subs :
       /\ inSampler[u] /\ ~disposed[u]
       /\ (frozenMkId[u] = -1 \/ frozenMkId[u] = mkQueryId)
       /\ ~(excludedMkId[u] # 0 /\ excludedMkId[u] = mkQueryId)
       /\ (~IsProcfs \/ u \in mkQueried)}
  /\ UNCHANGED <<idQueryId, idInFlight, idDelivering, idFailed, idPending,
                 mkQueryId, mkInFlight, mkQueried,
                 subPhase, leaseReleased, leaseReleaseErr,
                 preLeaseMkId, excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

\* Deliver marker result to one subscriber u (sampler.ts:357-376)
SamplerDeliverMarkerTo(u, violationFound) ==
  /\ mkDelivering /\ u \in mkPending
  /\ violationFound \in {FALSE, TRUE}
  /\ (mkFailed => ~violationFound) \* Canonicalize: mkFailed already implies failure
  /\ LET blockedByFresh == ~initProcfsPending[u] /\ initFreshPending[u]
     IN /\ ~blockedByFresh
        /\ mkPending' = mkPending \ {u}
        /\ initProcfsPending' = [initProcfsPending EXCEPT ![u] = FALSE]
        /\ IF ~disposed[u] THEN
             LET badDelivery == (mkQueryId = preLeaseMkId[u] /\ preLeaseMkId[u] # 0)
                                \/ (IsProcfs /\ u \notin mkQueried)
                 failed == mkFailed \/ violationFound
             IN /\ deliveredPreLeaseOrUnqueried' = (deliveredPreLeaseOrUnqueried \/ badDelivery)
                /\ obsFailed' = [obsFailed EXCEPT ![u] = @ \/ failed]
                /\ termReason' = [termReason EXCEPT ![u] = IF failed /\ @ = "none" THEN "abort" ELSE @]
                /\ UNCHANGED deliveredAfterDispose
           ELSE
             /\ UNCHANGED <<deliveredPreLeaseOrUnqueried, obsFailed, termReason, deliveredAfterDispose>>
  /\ UNCHANGED <<idQueryId, idInFlight, idDelivering, idFailed, idPending,
                 mkQueryId, mkInFlight, mkDelivering, mkFailed, mkQueried,
                 subPhase, leaseReleased, leaseReleaseErr, preLeaseMkId,
                 excludedMkId, initFreshPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 cleanupFailed, gradingAccepted,
                 signaledStaleProcfsOverlap, acceptedGradingOnFailure,
                 reasonOverwritten, exitedWithoutRelease>>

\* Finish marker query once all pending deliveries complete (sampler.ts:453-459)
SamplerFinishMarker ==
  /\ mkInFlight /\ mkDelivering /\ mkPending = {}
  /\ mkInFlight' = FALSE
  /\ mkDelivering' = FALSE
  /\ mkFailed' = FALSE
  /\ mkQueried' = {}
  /\ excludedMkId' = [u \in Subs |-> IF excludedMkId[u] = mkQueryId THEN 0 ELSE excludedMkId[u]]
  /\ preLeaseMkId' = [u \in Subs |-> IF preLeaseMkId[u] = mkQueryId /\ subPhase[u] # "leased" THEN 0 ELSE preLeaseMkId[u]]
  /\ UNCHANGED <<idQueryId, idInFlight, idDelivering, idFailed, idPending,
                 mkQueryId, mkPending, subPhase, leaseReleased, leaseReleaseErr,
                 initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, termReason, gradingAccepted, ghostVars>>

(* ==================== 3. RUNPROVIDERPROCESS & TERMINATEPOSIXPROCESSTREE ==================== *)

\* External abort/timeout/max-buffer latches terminationReason before close (process.ts:258-295)
TriggerEarlyAbort(u) ==
  /\ subPhase[u] = "observing"
  /\ termReason[u] = "none"
  /\ termReason' = [termReason EXCEPT ![u] = "abort"]
  /\ UNCHANGED <<samplerVars, subPhase, leaseReleased, leaseReleaseErr,
                 preLeaseMkId, excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 obsFailed, cleanupFailed, gradingAccepted, ghostVars>>

\* Enter terminatePosixProcessTree (process-tree-termination.ts:316-341):
\* freezes finalSamplerQueries and detects overlappingProcfsQuery
BeginTermination(u, closeReason) ==
  /\ subPhase[u] = "observing"
  /\ closeReason \in {"complete", "abort"}
  /\ LET effectiveReason == IF termReason[u] = "none" THEN closeReason ELSE termReason[u]
         idQ == IF idInFlight THEN idQueryId ELSE 0
         mkQ == IF mkInFlight /\ ~(excludedMkId[u] # 0 /\ excludedMkId[u] = mkQueryId) THEN mkQueryId ELSE 0
         overlap == IsProcfs /\ (idQ # 0 \/ mkQ # 0 \/ initFreshPending[u])
     IN /\ termReason' = [termReason EXCEPT ![u] = effectiveReason]
        /\ reasonOverwritten' = (reasonOverwritten \/ (termReason[u] # "none" /\ effectiveReason # termReason[u]))
        /\ frozenIdId' = [frozenIdId EXCEPT ![u] = idQ]
        /\ frozenMkId' = [frozenMkId EXCEPT ![u] = mkQ]
        /\ overlapAtTerm' = [overlapAtTerm EXCEPT ![u] = overlap]
        /\ subPhase' = [subPhase EXCEPT ![u] = "term_drain"]
  /\ UNCHANGED <<samplerVars, leaseReleased, leaseReleaseErr,
                 preLeaseMkId, excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, obsFailed, cleanupFailed, gradingAccepted,
                 deliveredPreLeaseOrUnqueried, deliveredAfterDispose,
                 signaledStaleProcfsOverlap, acceptedGradingOnFailure, exitedWithoutRelease>>

\* Drain frozen pendingObservations, complete termination-start snap1, dispose & unsubscribe,
\* and synchronously decide whether overlapping procfs needs fresh snap2 (termination.ts:346-405)
FinishTermDrainAndSnap1(u, outcome) ==
  /\ subPhase[u] = "term_drain"
  \* outcome: "snap_fail" | "no_targets" | "targets_single_attempt" | "targets_multi_attempt"
  /\ outcome \in {"snap_fail", "no_targets", "targets_single_attempt", "targets_multi_attempt"}
  /\ ~initFreshPending[u]
  /\ ~initProcfsPending[u]
  /\ (frozenIdId[u] > 0 => (~idInFlight \/ idQueryId # frozenIdId[u] \/ (idDelivering /\ u \notin idPending)))
  /\ (frozenMkId[u] > 0 => (~mkInFlight \/ mkQueryId # frozenMkId[u] \/ (mkDelivering /\ u \notin mkPending)))
  /\ disposed' = [disposed EXCEPT ![u] = TRUE]
  /\ inSampler' = [inSampler EXCEPT ![u] = FALSE]
  /\ preLeaseMkId' = [preLeaseMkId EXCEPT ![u] = 0]
  /\ excludedMkId' = [excludedMkId EXCEPT ![u] = 0]
  /\ frozenIdId' = [frozenIdId EXCEPT ![u] = -1]
  /\ frozenMkId' = [frozenMkId EXCEPT ![u] = -1]
  /\ overlapAtTerm' = [overlapAtTerm EXCEPT ![u] = FALSE]
  /\ IF outcome = "snap_fail" THEN
       /\ obsFailed' = [obsFailed EXCEPT ![u] = TRUE]
       /\ cleanupFailed' = [cleanupFailed EXCEPT ![u] = TRUE]
       /\ subPhase' = [subPhase EXCEPT ![u] = "releasing"]
       /\ UNCHANGED signaledStaleProcfsOverlap
     ELSE IF outcome = "targets_single_attempt" /\ overlapAtTerm[u] THEN
       \* process-tree-termination.ts:382-389 takes fresh snap2 before signaling!
       /\ subPhase' = [subPhase EXCEPT ![u] = "term_snap2"]
       /\ UNCHANGED <<obsFailed, cleanupFailed, signaledStaleProcfsOverlap>>
     ELSE IF outcome = "no_targets" THEN
       /\ cleanupFailed' = [cleanupFailed EXCEPT ![u] = obsFailed[u]]
       /\ subPhase' = [subPhase EXCEPT ![u] = "releasing"]
       /\ UNCHANGED <<obsFailed, signaledStaleProcfsOverlap>>
     ELSE
       \* Signaling targets directly from snap1
       /\ signaledStaleProcfsOverlap' = (signaledStaleProcfsOverlap
            \/ (IsProcfs /\ overlapAtTerm[u] /\ outcome = "targets_single_attempt"))
       /\ cleanupFailed' = [cleanupFailed EXCEPT ![u] = obsFailed[u]]
       /\ subPhase' = [subPhase EXCEPT ![u] = "releasing"]
       /\ UNCHANGED obsFailed
  /\ UNCHANGED <<samplerVars, leaseReleased, leaseReleaseErr,
                 initFreshPending, initProcfsPending, preFreshIdId,
                 termReason, gradingAccepted,
                 deliveredPreLeaseOrUnqueried, deliveredAfterDispose,
                 acceptedGradingOnFailure, reasonOverwritten, exitedWithoutRelease>>

\* Fresh snap2 after overlapping procfs drain completes (process-tree-termination.ts:386-389)
TermCompleteSnap2(u, snap2Failed) ==
  /\ subPhase[u] = "term_snap2"
  /\ snap2Failed \in {FALSE, TRUE}
  /\ obsFailed' = [obsFailed EXCEPT ![u] = @ \/ snap2Failed]
  /\ cleanupFailed' = [cleanupFailed EXCEPT ![u] = obsFailed[u] \/ snap2Failed]
  /\ subPhase' = [subPhase EXCEPT ![u] = "releasing"]
  /\ UNCHANGED <<samplerVars, leaseReleased, leaseReleaseErr,
                 preLeaseMkId, excludedMkId, initFreshPending, initProcfsPending, preFreshIdId,
                 inSampler, disposed, frozenIdId, frozenMkId, overlapAtTerm,
                 termReason, gradingAccepted, ghostVars>>

\* process.ts:388-418: release inspectionLease and resolve or throw ProviderProcessCleanupError
ReleaseLeaseAndFinish(u, relErr) ==
  /\ subPhase[u] = "releasing"
  /\ relErr \in {FALSE, TRUE}
  /\ leaseReleased' = [leaseReleased EXCEPT ![u] = TRUE]
  /\ leaseReleaseErr' = [leaseReleaseErr EXCEPT ![u] = relErr]
  /\ termReason' = [termReason EXCEPT ![u] = "none"]
  /\ LET anyFail == cleanupFailed[u] \/ obsFailed[u] \/ relErr
     IN /\ IF anyFail THEN
             /\ subPhase' = [subPhase EXCEPT ![u] = "done_err"]
             /\ gradingAccepted' = [gradingAccepted EXCEPT ![u] = FALSE]
             /\ UNCHANGED acceptedGradingOnFailure
           ELSE
             /\ subPhase' = [subPhase EXCEPT ![u] = "done_ok"]
             /\ gradingAccepted' = [gradingAccepted EXCEPT ![u] = TRUE]
             /\ acceptedGradingOnFailure' = (acceptedGradingOnFailure \/ obsFailed[u] \/ cleanupFailed[u] \/ relErr)
        /\ exitedWithoutRelease' = (exitedWithoutRelease \/ ~TRUE)
  /\ UNCHANGED <<samplerVars, preLeaseMkId, excludedMkId, initFreshPending,
                 initProcfsPending, preFreshIdId, inSampler, disposed,
                 frozenIdId, frozenMkId, overlapAtTerm, obsFailed, cleanupFailed,
                 deliveredPreLeaseOrUnqueried, deliveredAfterDispose,
                 signaledStaleProcfsOverlap, reasonOverwritten>>

Next ==
  \/ SamplerStartIdentity
  \/ \E f \in {FALSE, TRUE} : SamplerIdentityReady(f)
  \/ SamplerFinishIdentity
  \/ SamplerStartMarker
  \/ \E f \in {FALSE, TRUE} : SamplerMarkerReady(f)
  \/ SamplerFinishMarker
  \/ \E u \in Subs :
       \/ AcquireLease(u)
       \/ SubscribeObservation(u)
       \/ \E f \in {FALSE, TRUE} : CompleteInitialFreshRead(u, f)
       \/ \E v \in {FALSE, TRUE} : SamplerDeliverIdentityTo(u, v)
       \/ \E v \in {FALSE, TRUE} : SamplerDeliverMarkerTo(u, v)
       \/ TriggerEarlyAbort(u)
       \/ \E r \in {"complete", "abort"} : BeginTermination(u, r)
       \/ \E out \in {"snap_fail", "no_targets", "targets_single_attempt", "targets_multi_attempt"} :
            FinishTermDrainAndSnap1(u, out)
       \/ \E sf \in {FALSE, TRUE} : TermCompleteSnap2(u, sf)
       \/ \E re \in {FALSE, TRUE} : ReleaseLeaseAndFinish(u, re)

Spec == Init /\ [][Next]_vars

(* ==================== SAFETY INVARIANTS ==================== *)

\* 1. Never deliver a pre-lease marker scan or an unqueried procfs marker scan
NoPreLeaseOrUnqueriedDelivery == ~deliveredPreLeaseOrUnqueried

\* 2. Never deliver sampler mutations to a disposed observer
NoPostDisposeDelivery == ~deliveredAfterDispose

\* 3. On Linux procfs, never signal targets after overlapping queries without fresh snap2
OverlappingProcfsFreshAuthority == ~signaledStaleProcfsOverlap

\* 4. Never accept grading evidence when observation, cleanup, or lease release failed
CleanupFailureBlocksGrading ==
  /\ ~acceptedGradingOnFailure
  /\ \A u \in Subs : gradingAccepted[u] => (~obsFailed[u] /\ ~cleanupFailed[u] /\ ~leaseReleaseErr[u])

\* 5. First latched terminationReason is never overwritten by a later close/complete
TerminationReasonMonotonicity == ~reasonOverwritten

\* 6. Acquired inspection lease is always released before runProviderProcess finishes
LeaseAlwaysReleasedOnExit ==
  /\ ~exitedWithoutRelease
  /\ \A u \in Subs : subPhase[u] \in {"done_ok", "done_err"} => leaseReleased[u]

=============================================================================
