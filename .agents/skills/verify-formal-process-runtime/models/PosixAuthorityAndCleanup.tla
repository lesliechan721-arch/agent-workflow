---------------------- MODULE PosixAuthorityAndCleanup ----------------------
(*
  Faithful formal model of the POSIX verified-observed process-tree
  ownership, PID/PGID reuse protection, lease validation, multi-step
  unreadable-marker confirmation, and 3-stage termination protocol:
    - packages/process-runtime/src/process-tree-types.ts
      (identityMatches, refreshDescendants, refreshObservedProcesses,
       usesLinuxProcfs)
    - packages/process-runtime/src/process-tree-posix-reconcile.ts
      (groupLeaderWasReused, retainRootReuse, expectedProcessGroup,
       isRelevantPosixProcess, acceptPosixSnapshot,
       latchLiveDescendantCompletionFailure)
    - packages/process-runtime/src/process-tree-posix-query.ts
      (confirmDarwinMarkers, validateLeaseSnapshot)
    - packages/process-runtime/src/process-tree-termination.ts
      (signalIdentity, safelyOwnedProcessGroup, signalProcessGroup,
       readImmediatePosixSnapshot, terminatePosixProcessTree)

  Modes (via CONSTANT Mode):
    - "procfs": Linux leased procfs verified-observed (linuxProcessInspection='procfs',
      enforceCooperativeProcessGroup=TRUE, lease present).
    - "ps-darwin": Darwin / Linux ps leased verified-observed (enforceCooperativeProcessGroup=TRUE,
      lease present, confirmDarwinMarkers on suspects, retainRootReuse persisted).
*)

EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  Mode,          \* "procfs" | "ps-darwin"
  MaxIncarn,     \* Max OS PID-reuse incarnations per slot (e.g. 2)
  MaxObsSnaps    \* Max periodic observation snapshots before termination (e.g. 2)

StrictProcfs == Mode = "procfs"
IsDarwinPs == Mode = "ps-darwin"

NoRow == [
  present |-> FALSE,
  incarn |-> 0,
  owner |-> "none",
  pgid |-> "none",
  ppid |-> "none",
  marker |-> FALSE,
  unreadable |-> FALSE,
  zombie |-> FALSE,
  replaced |-> FALSE
]

VARIABLES
  \* ---- Ground-truth OS state (2 dynamic PID slots r & c + lease sentinel s) ----
  rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
  cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie,
  sValid,                  \* BOOLEAN: lease sentinel alive with matching startTime & marker

  \* ---- ObservationState (process-tree-types.ts:212-242) ----
  obsRoot,                 \* 0..MaxIncarn: state.root?.incarn (0 = undefined)
  obsDesc,                 \* 0..MaxIncarn: state.descendants.get(c)?.incarn (0 = undefined)
  obsDescMarkerConf,       \* BOOLEAN: state.descendants.get(c)?.markerConfirmed
  obsRootPgidSet,          \* BOOLEAN: state.rootPgid !== undefined (always "r" when set)
  obsRootPgidMode,         \* "undef" | "owned" | "shared" | "missing" | "reused"
  obsUnmarkedRootCand,     \* 0..MaxIncarn: state.unmarkedRootCandidate?.incarn
  obsFailed,               \* BOOLEAN: state.failure !== undefined
  obsCount,                \* 0..MaxObsSnaps

  \* ---- Protocol control & in-flight snapshot ----
  phase,                   \* "observing" | "obs_recheck" | "obs_settled"
                           \* | "term_start_recheck" | "term_sigterm"
                           \* | "term_kill_wait" | "term_kill_recheck" | "term_sigkill"
                           \* | "term_verify_wait" | "term_verify_recheck" | "term_verify_done"
                           \* | "done_confirmed" | "done_failed"
  termReason,              \* "none" | "complete" | "abort"
  snapR,                   \* Snapshot row for PID r
  snapC,                   \* Snapshot row for PID c
  snapSValid,              \* Snapshot sentinel validity
  snapConfUnmarkedR,       \* BOOLEAN: r \in snapshot.confirmedUnmarkedPids
  snapConfUnmarkedC,       \* BOOLEAN: c \in snapshot.confirmedUnmarkedPids
  snapConfExitedR,         \* BOOLEAN: r \in confirmedExitedPids
  snapConfExitedC,         \* BOOLEAN: c \in confirmedExitedPids
  snapStillPresentR,       \* BOOLEAN: r in stillPresent awaiting settled procfs read
  snapStillPresentC,       \* BOOLEAN: c in stillPresent awaiting settled procfs read

  \* ---- Ghost observers for safety invariants ----
  misdirectedPidSignal,    \* Sent per-PID signal to innocent/unmarked-procfs/replaced row
  misdirectedGroupSignal,  \* Sent -pgid signal while innocent member exists in pgid "r"
  signaledSentinel,        \* Ever targeted lease sentinel s
  groupSignalBadMode,      \* Sent -pgid while rootPgidMode \in {"undef", "shared", "reused"}
  falseConfirmedCleanup,   \* Returned confirmed cleanup despite live/invalid/violated evidence
  completedWithLiveDesc    \* Returned confirmed cleanup for reason="complete" despite known live descendant

vars == <<
  rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
  cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie,
  sValid,
  obsRoot, obsDesc, obsDescMarkerConf, obsRootPgidSet, obsRootPgidMode,
  obsUnmarkedRootCand, obsFailed, obsCount,
  phase, termReason, snapR, snapC, snapSValid,
  snapConfUnmarkedR, snapConfUnmarkedC, snapConfExitedR, snapConfExitedC,
  snapStillPresentR, snapStillPresentC,
  misdirectedPidSignal, misdirectedGroupSignal, signaledSentinel,
  groupSignalBadMode, falseConfirmedCleanup, completedWithLiveDesc
>>

osVars == <<
  rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
  cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie,
  sValid
>>

obsStateVars == <<
  obsRoot, obsDesc, obsDescMarkerConf, obsRootPgidSet, obsRootPgidMode,
  obsUnmarkedRootCand, obsFailed, obsCount
>>

snapVars == <<
  snapR, snapC, snapSValid,
  snapConfUnmarkedR, snapConfUnmarkedC, snapConfExitedR, snapConfExitedC,
  snapStillPresentR, snapStillPresentC
>>

ghostVars == <<
  misdirectedPidSignal, misdirectedGroupSignal, signaledSentinel,
  groupSignalBadMode, falseConfirmedCleanup, completedWithLiveDesc
>>

ClearSnap ==
  /\ snapR' = NoRow
  /\ snapC' = NoRow
  /\ snapSValid' = TRUE
  /\ snapConfUnmarkedR' = FALSE
  /\ snapConfUnmarkedC' = FALSE
  /\ snapConfExitedR' = FALSE
  /\ snapConfExitedC' = FALSE
  /\ snapStillPresentR' = FALSE
  /\ snapStillPresentC' = FALSE

\* ---- Pure helper operators matching TypeScript source line-for-line ----

CurrentRowR ==
  IF rAlive THEN
    [present |-> TRUE, incarn |-> rIncarn, owner |-> rOwner, pgid |-> rPgid,
     ppid |-> "init", marker |-> (rMarker /\ ~rUnreadable /\ ~rZombie),
     unreadable |-> (rUnreadable /\ ~rZombie), zombie |-> rZombie, replaced |-> FALSE]
  ELSE NoRow

CurrentRowC ==
  IF cAlive THEN
    [present |-> TRUE, incarn |-> cIncarn, owner |-> cOwner, pgid |-> cPgid,
     ppid |-> cPpid, marker |-> (cMarker /\ ~cUnreadable /\ ~cZombie),
     unreadable |-> (cUnreadable /\ ~cZombie), zombie |-> cZombie, replaced |-> FALSE]
  ELSE NoRow

\* process-tree-posix-reconcile.ts:137-141 groupLeaderWasReused(state, table)
GroupLeaderWasReused(mode, rootInc, rowR) ==
  \/ mode = "reused"
  \/ (mode = "owned" /\ rowR.present /\ rowR.incarn # rootInc)

\* process-tree-posix-reconcile.ts:144-156 retainRootReuse(state, table)
RetainRootReuse(pgidSet, mode, rootInc, rowR) ==
  IF rootInc # 0 /\ rowR.present /\ mode # "shared"
     /\ (IF StrictProcfs THEN rowR.incarn > rootInc ELSE rowR.incarn # rootInc)
  THEN [pgidSet |-> TRUE, mode |-> "reused"]
  ELSE [pgidSet |-> pgidSet, mode |-> mode]

\* process-tree-posix-reconcile.ts:161-165 expectedProcessGroup(state)
ExpectedPgidExists(pgidSet, mode) ==
  \/ pgidSet
  \/ mode = "missing"
  \/ (mode = "undef" /\ StrictProcfs)

\* process-tree-posix-reconcile.ts:183-190 isRelevantPosixProcess(state, pid, entry, table)
IsRelevantR(rootInc, rowR) ==
  rowR.present /\ (rootInc = 0 \/ rowR.incarn = rootInc)
IsRelevantC(pgidSet, mode, rootInc, descInc, rowR, rowC) ==
  /\ rowC.present
  /\ \/ (descInc # 0 /\ descInc = rowC.incarn)
     \/ (mode # "shared" /\ rowC.pgid = "r" /\ ~GroupLeaderWasReused(mode, rootInc, rowR))

\* process-tree-posix-reconcile.ts:253-259 needsConfirmation(pid)
NeedsConfR(rootInc, rowR, confExitedR) ==
  /\ ~confExitedR
  /\ rowR.present /\ ~rowR.zombie
  /\ ~(rootInc # 0 /\ rowR.incarn # rootInc)

NeedsConfC(pgidSet, mode, rootInc, descInc, rowR, rowC, confExitedC, confUnmarkedC) ==
  /\ ~confExitedC
  /\ rowC.present /\ ~rowC.zombie
  /\ (IsRelevantC(pgidSet, mode, rootInc, descInc, rowR, rowC) \/ confUnmarkedC)

\* process-tree-types.ts:468-517 refreshObservedProcesses + refreshDescendants (strictProcfs)
RefreshRoot(rootInc, rowR) ==
  IF rootInc = 0 /\ rowR.present /\ rowR.marker /\ ~rowR.replaced
  THEN rowR.incarn ELSE rootInc

RefreshDescByMarker(descInc, rowC) ==
  IF rowC.present /\ rowC.marker /\ ~rowC.replaced /\
     (descInc = 0 \/ descInc = rowC.incarn \/ (StrictProcfs /\ rowC.incarn > descInc))
  THEN rowC.incarn ELSE descInc

RefreshDescByParent(rootInc, descInc, rowR, rowC) ==
  IF StrictProcfs /\ rowC.present /\ ~rowC.replaced
     /\ rowR.present /\ ~rowR.replaced /\ rootInc # 0 /\ rowR.incarn = rootInc
     /\ rowC.ppid = "r"
     /\ (descInc = 0 \/ descInc = rowC.incarn)
  THEN rowC.incarn ELSE descInc

\* process-tree-posix-reconcile.ts:266-318 inspectProcessGroup (pgidSet, mode, violation)
NextRootPgidState(pgidSet, mode, rootInc, rowR, rowC) ==
  IF mode # "undef" THEN [pgidSet |-> pgidSet, mode |-> mode, sharedFail |-> FALSE, unconf |-> FALSE]
  ELSE IF rootInc # 0 /\ rowR.present /\ ~rowR.replaced /\ rowR.incarn = rootInc /\ rowR.marker THEN
    IF rowR.pgid = "r"
    THEN [pgidSet |-> TRUE, mode |-> "owned", sharedFail |-> FALSE, unconf |-> FALSE]
    ELSE [pgidSet |-> pgidSet, mode |-> "shared", sharedFail |-> TRUE, unconf |-> FALSE]
  ELSE IF ~rowR.present /\ rowC.present /\ ~rowC.replaced /\ (rowC.marker \/ (rowC.pgid = "r" /\ ~rowC.zombie)) THEN
    [pgidSet |-> TRUE, mode |-> "missing", sharedFail |-> FALSE, unconf |-> FALSE]
  ELSE IF StrictProcfs THEN
    [pgidSet |-> pgidSet, mode |-> "undef", sharedFail |-> FALSE, unconf |-> TRUE]
  ELSE
    [pgidSet |-> pgidSet, mode |-> "undef", sharedFail |-> FALSE, unconf |-> FALSE]

GroupDepartureDetected(pgidSet, mode, unconf, rootInc, descInc, rowR, rowC) ==
  LET checkExp == unconf \/ ExpectedPgidExists(pgidSet, mode)
      rDepart == checkExp /\ rowR.present /\ ~rowR.replaced /\ (~StrictProcfs \/ ~rowR.zombie)
                 /\ ((rootInc # 0 /\ rowR.incarn = rootInc) \/ rowR.marker)
                 /\ rowR.pgid # "r"
      cDepart == checkExp /\ rowC.present /\ ~rowC.replaced /\ (~StrictProcfs \/ ~rowC.zombie)
                 /\ ((descInc # 0 /\ descInc = rowC.incarn) \/ rowC.marker)
                 /\ rowC.pgid # "r"
  IN rDepart \/ cDepart

\* process-tree-posix-reconcile.ts:836-858 latchLiveDescendantCompletionFailure
LiveDescAtCompletion(descInc, descMarkerConf, rowC) ==
  /\ descInc # 0
  /\ (~StrictProcfs \/ (descMarkerConf /\ ~rowC.replaced))
  /\ rowC.present /\ rowC.incarn = descInc /\ ~rowC.zombie

\* process-tree-termination.ts:151-175 safelyOwnedProcessGroup(state, snapshot)
SafelyOwnedGroup(pgidSet, mode, rootInc, descInc, rowR, rowC) ==
  LET rMem == rowR.present /\ ~rowR.zombie /\ rowR.pgid = "r"
      cMem == rowC.present /\ ~rowC.zombie /\ rowC.pgid = "r"
      hasMembers == rMem \/ cMem
      originalLeaderPresent ==
        ~StrictProcfs /\ mode = "owned" /\ rootInc # 0 /\ rowR.present /\ rowR.incarn = rootInc
      unverifiedMember ==
        \/ (rMem /\ (rootInc # rowR.incarn \/ (StrictProcfs /\ (rowR.replaced \/ ~rowR.marker))))
        \/ (cMem /\ (descInc # rowC.incarn \/ (StrictProcfs /\ (rowC.replaced \/ ~rowC.marker))))
  IN /\ pgidSet
     /\ ~GroupLeaderWasReused(mode, rootInc, rowR)
     /\ hasMembers
     /\ (originalLeaderPresent \/ ~unverifiedMember)

\* process-tree-termination.ts:357-382 liveIdentities, liveMarkerPids, hasTargets
LiveIdentR(rootInc, rowR) == rootInc # 0 /\ rowR.present /\ rowR.incarn = rootInc /\ ~rowR.zombie
LiveIdentC(descInc, rowC) == descInc # 0 /\ rowC.present /\ rowC.incarn = descInc /\ ~rowC.zombie

HasTargets(pgidSet, mode, rootInc, descInc, rowR, rowC) ==
  \/ LiveIdentR(rootInc, rowR)
  \/ LiveIdentC(descInc, rowC)
  \/ (rowR.present /\ rowR.marker /\ ~rowR.zombie)
  \/ (rowC.present /\ rowC.marker /\ ~rowC.zombie)
  \/ SafelyOwnedGroup(pgidSet, mode, rootInc, descInc, rowR, rowC)

\* Whether any live non-zombie innocent process is currently in pgid "r" in snapshot
InnocentInGroupR(rowR, rowC) ==
  \/ (rowR.present /\ ~rowR.zombie /\ rowR.pgid = "r" /\ rowR.owner = "innocent")
  \/ (rowC.present /\ ~rowC.zombie /\ rowC.pgid = "r" /\ rowC.owner = "innocent")

\* ---- Initial State ----
Init ==
  /\ rAlive = TRUE
  /\ rIncarn = 1
  /\ rOwner = "provider"
  /\ rPgid \in {"r", "other"}   \* normally "r" (detached: true), or "other" to test shared-group rejection
  /\ rMarker = TRUE
  /\ rUnreadable = FALSE
  /\ rZombie = FALSE
  /\ cAlive = FALSE
  /\ cIncarn = 0
  /\ cOwner = "none"
  /\ cPpid = "none"
  /\ cPgid = "none"
  /\ cMarker = FALSE
  /\ cUnreadable = FALSE
  /\ cZombie = FALSE
  /\ sValid = TRUE
  /\ obsRoot = 0
  /\ obsDesc = 0
  /\ obsDescMarkerConf = FALSE
  /\ obsRootPgidSet = FALSE
  /\ obsRootPgidMode = "undef"
  /\ obsUnmarkedRootCand = 0
  /\ obsFailed = FALSE
  /\ obsCount = 0
  /\ phase = "observing"
  /\ termReason = "none"
  /\ snapR = NoRow
  /\ snapC = NoRow
  /\ snapSValid = TRUE
  /\ snapConfUnmarkedR = FALSE
  /\ snapConfUnmarkedC = FALSE
  /\ snapConfExitedR = FALSE
  /\ snapConfExitedC = FALSE
  /\ snapStillPresentR = FALSE
  /\ snapStillPresentC = FALSE
  /\ misdirectedPidSignal = FALSE
  /\ misdirectedGroupSignal = FALSE
  /\ signaledSentinel = FALSE
  /\ groupSignalBadMode = FALSE
  /\ falseConfirmedCleanup = FALSE
  /\ completedWithLiveDesc = FALSE

(* ==================== 1. OS PROCESS LIFECYCLE & POSIX PID/PGID REUSE ==================== *)

OsCanStep ==
  phase \in {
    "observing", "obs_recheck", "obs_settled",
    "term_start_recheck", "term_kill_wait", "term_kill_recheck",
    "term_verify_wait", "term_verify_recheck"
  }

\* Provider root forks a provider child into slot c (inherits pgid and marker)
OsForkProviderChild ==
  /\ OsCanStep
  /\ rAlive /\ ~rZombie /\ rOwner = "provider"
  /\ ~cAlive /\ cIncarn < MaxIncarn
  /\ cAlive' = TRUE
  /\ cIncarn' = cIncarn + 1
  /\ cOwner' = "provider"
  /\ cPpid' = "r"
  /\ cPgid' = rPgid
  /\ cMarker' = rMarker
  /\ cUnreadable' = FALSE
  /\ cZombie' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Provider child leaves initial process group (setsid / setpgid -> pgid = "c")
OsChildLeaveGroup ==
  /\ OsCanStep
  /\ cAlive /\ ~cZombie /\ cOwner = "provider" /\ cPgid = "r"
  /\ cPgid' = "c"
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
                 cAlive, cIncarn, cOwner, cPpid, cMarker, cUnreadable, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Provider root or child strips its environment marker (contract violation)
OsRootLoseMarker ==
  /\ OsCanStep
  /\ rAlive /\ ~rZombie /\ rOwner = "provider" /\ rMarker
  /\ rMarker' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rUnreadable, rZombie,
                 cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

OsChildLoseMarker ==
  /\ OsCanStep
  /\ cAlive /\ ~cZombie /\ cOwner = "provider" /\ cMarker
  /\ cMarker' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
                 cAlive, cIncarn, cOwner, cPpid, cPgid, cUnreadable, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Transient exec / unreadable environ toggle on live root or child
OsToggleRootUnreadable ==
  /\ OsCanStep
  /\ rAlive /\ ~rZombie
  /\ rUnreadable' = ~rUnreadable
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rZombie,
                 cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

OsToggleChildUnreadable ==
  /\ OsCanStep
  /\ cAlive /\ ~cZombie
  /\ cUnreadable' = ~cUnreadable
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
                 cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Root becomes zombie or exits (reparenting live child c to init)
OsRootZombie ==
  /\ OsCanStep
  /\ rAlive /\ ~rZombie
  /\ rZombie' = TRUE
  /\ rUnreadable' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker,
                 cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

OsRootExit ==
  /\ OsCanStep
  /\ rAlive
  /\ rAlive' = FALSE
  /\ rZombie' = FALSE
  /\ rUnreadable' = FALSE
  /\ cPpid' = IF cAlive /\ cPpid = "r" THEN "init" ELSE cPpid
  /\ UNCHANGED <<rIncarn, rOwner, rPgid, rMarker,
                 cAlive, cIncarn, cOwner, cPgid, cMarker, cUnreadable, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Child becomes zombie or exits
OsChildZombie ==
  /\ OsCanStep
  /\ cAlive /\ ~cZombie
  /\ cZombie' = TRUE
  /\ cUnreadable' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
                 cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

OsChildExit ==
  /\ OsCanStep
  /\ cAlive
  /\ cAlive' = FALSE
  /\ cZombie' = FALSE
  /\ cUnreadable' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
                 cIncarn, cOwner, cPpid, cPgid, cMarker, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* POSIX PID reuse at root slot r by an unrelated innocent process I1:
\* Legal POSIX kernel rule: I1 may become leader of pgid "r" (setpgid(0,0))
\* IFF no live process currently occupies pgid "r"; otherwise I1 has pgid "other".
OsReuseRootByInnocent(newPgid) ==
  /\ OsCanStep
  /\ ~rAlive /\ rIncarn < MaxIncarn
  /\ newPgid \in {"r", "other"}
  /\ (newPgid = "r" => ~(cAlive /\ cPgid = "r"))
  /\ rAlive' = TRUE
  /\ rIncarn' = rIncarn + 1
  /\ rOwner' = "innocent"
  /\ rPgid' = newPgid
  /\ rMarker' = FALSE
  /\ rUnreadable' = FALSE
  /\ rZombie' = FALSE
  /\ UNCHANGED <<cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Innocent leader I1 at slot r forks an unrelated innocent child I2 into slot c
\* (inheriting I1's pgid — notably pgid "r" when I1 became leader of pgid "r"!)
OsInnocentRootForksChild ==
  /\ OsCanStep
  /\ rAlive /\ ~rZombie /\ rOwner = "innocent"
  /\ ~cAlive /\ cIncarn < MaxIncarn
  /\ cAlive' = TRUE
  /\ cIncarn' = cIncarn + 1
  /\ cOwner' = "innocent"
  /\ cPpid' = "r"
  /\ cPgid' = rPgid
  /\ cMarker' = FALSE
  /\ cUnreadable' = FALSE
  /\ cZombie' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Unrelated innocent process reuses observed child slot c outside pgid "r"
OsReuseChildByInnocent ==
  /\ OsCanStep
  /\ obsDesc # 0
  /\ ~cAlive /\ cIncarn < MaxIncarn
  /\ cAlive' = TRUE
  /\ cIncarn' = cIncarn + 1
  /\ cOwner' = "innocent"
  /\ cPpid' = "init"
  /\ cPgid' = "other"
  /\ cMarker' = FALSE
  /\ cUnreadable' = FALSE
  /\ cZombie' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie, sValid,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

\* Lease sentinel dies or loses marker unexpectedly
OsSentinelInvalidated ==
  /\ OsCanStep
  /\ sValid
  /\ sValid' = FALSE
  /\ UNCHANGED <<rAlive, rIncarn, rOwner, rPgid, rMarker, rUnreadable, rZombie,
                 cAlive, cIncarn, cOwner, cPpid, cPgid, cMarker, cUnreadable, cZombie,
                 obsStateVars, phase, termReason, snapVars, ghostVars>>

(* ==================== 2. SNAPSHOT RECONCILIATION (acceptPosixSnapshot) ==================== *)

\* Helper: apply inspectLeasedProcfsTable (process-tree-posix-reconcile.ts:319-343)
ApplyProcfsInspect(rowR, rowC, sv, checkCompletion, nextOkPhase, nextRecheckPhase, nextFailPhase) ==
  IF ~sv THEN
    /\ obsFailed' = TRUE
    /\ phase' = nextFailPhase
    /\ ClearSnap
    /\ UNCHANGED <<obsRoot, obsDesc, obsDescMarkerConf, obsRootPgidSet, obsRootPgidMode,
                   obsUnmarkedRootCand>>
  ELSE
    LET rr == RetainRootReuse(obsRootPgidSet, obsRootPgidMode, obsRoot, rowR)
        root1 == RefreshRoot(obsRoot, rowR)
        descM == RefreshDescByMarker(obsDesc, rowC)
        desc1 == RefreshDescByParent(root1, descM, rowR, rowC)
        descMC1 == obsDescMarkerConf \/ (rowC.present /\ rowC.marker /\ ~rowC.replaced /\ desc1 = rowC.incarn)
        pg == NextRootPgidState(rr.pgidSet, rr.mode, root1, rowR, rowC)
        depFail == GroupDepartureDetected(pg.pgidSet, pg.mode, pg.unconf, root1, desc1, rowR, rowC)
        negR == NeedsConfR(root1, rowR, FALSE) /\ ~rowR.marker /\ ~rowR.unreadable
        negC == NeedsConfC(pg.pgidSet, pg.mode, root1, desc1, rowR, rowC, FALSE, FALSE)
                /\ ~rowC.marker /\ ~rowC.unreadable
        compFail == checkCompletion /\ LiveDescAtCompletion(desc1, descMC1, rowC)
        anyFail == obsFailed \/ pg.sharedFail \/ depFail \/ negR \/ negC \/ compFail
        unrR == NeedsConfR(root1, rowR, FALSE) /\ rowR.unreadable
        unrC == NeedsConfC(pg.pgidSet, pg.mode, root1, desc1, rowR, rowC, FALSE, FALSE) /\ rowC.unreadable
    IN /\ obsRoot' = root1
       /\ obsDesc' = desc1
       /\ obsDescMarkerConf' = descMC1
       /\ obsRootPgidSet' = pg.pgidSet
       /\ obsRootPgidMode' = pg.mode
       /\ obsFailed' = anyFail
       /\ UNCHANGED obsUnmarkedRootCand
       /\ IF unrR \/ unrC THEN
            /\ phase' = nextRecheckPhase
            /\ snapR' = rowR
            /\ snapC' = rowC
            /\ snapSValid' = sv
            /\ snapConfUnmarkedR' = FALSE
            /\ snapConfUnmarkedC' = FALSE
            /\ snapConfExitedR' = FALSE
            /\ snapConfExitedC' = FALSE
            /\ snapStillPresentR' = FALSE
            /\ snapStillPresentC' = FALSE
          ELSE IF nextOkPhase = "observing" THEN
            /\ phase' = "observing"
            /\ ClearSnap
          ELSE
            /\ phase' = nextOkPhase
            /\ snapR' = rowR
            /\ snapC' = rowC
            /\ snapSValid' = sv
            /\ snapConfUnmarkedR' = FALSE
            /\ snapConfUnmarkedC' = FALSE
            /\ snapConfExitedR' = FALSE
            /\ snapConfExitedC' = FALSE
            /\ snapStillPresentR' = FALSE
            /\ snapStillPresentC' = FALSE

\* Helper: finalize ps-darwin reconciliation after optional unreadable recheck & confirmDarwinMarkers
\* (process-tree-posix-reconcile.ts:587-680)
ApplyPsDarwinFinalize(pgidSetIn, modeIn, rowR, rowC, sv, confUnmR, confUnmC, confExR, confExC,
                      extraFail, checkCompletion, nextOkPhase, nextFailPhase) ==
  LET stillUnrR == NeedsConfR(obsRoot, rowR, confExR) /\ rowR.unreadable
      stillUnrC == NeedsConfC(pgidSetIn, modeIn, obsRoot, obsDesc,
                              rowR, rowC, confExC, confUnmC) /\ rowC.unreadable
      unrFail == stillUnrR \/ stillUnrC
  IN IF ~sv THEN
       /\ obsFailed' = TRUE
       /\ obsRootPgidSet' = pgidSetIn
       /\ obsRootPgidMode' = modeIn
       /\ phase' = nextFailPhase
       /\ ClearSnap
       /\ UNCHANGED <<obsRoot, obsDesc, obsDescMarkerConf,
                      obsUnmarkedRootCand>>
     ELSE
       LET rootLiveNoMarker == rowR.present /\ ~rowR.zombie /\ ~confExR
                               /\ (obsRoot = 0 \/ obsRoot = rowR.incarn) /\ ~rowR.marker
           confUnmRoot == (confUnmR /\ ~confExR)
                          \/ (rootLiveNoMarker /\ obsUnmarkedRootCand = rowR.incarn)
           nextCand == IF rootLiveNoMarker THEN rowR.incarn ELSE 0
           rootMarkerFail == rowR.present /\ ~rowR.zombie /\ confUnmRoot
           root1 == RefreshRoot(obsRoot, rowR)
           desc1 == RefreshDescByMarker(obsDesc, rowC)
           descMC1 == obsDescMarkerConf \/ (rowC.present /\ rowC.marker /\ desc1 = rowC.incarn)
           pg == NextRootPgidState(pgidSetIn, modeIn, root1, rowR, rowC)
           depFail == GroupDepartureDetected(pg.pgidSet, pg.mode, pg.unconf, root1, desc1, rowR, rowC)
           knownRNoMarker == root1 # 0 /\ rowR.present /\ rowR.incarn = root1 /\ ~rowR.zombie /\ ~confExR /\ ~rowR.marker
           knownCNoMarker == desc1 # 0 /\ rowC.present /\ rowC.incarn = desc1 /\ ~rowC.zombie /\ ~confExC /\ ~rowC.marker
           confNoMarker == (confUnmR /\ rowR.present /\ ~confExR /\ ~rowR.zombie /\ ~rowR.marker)
                           \/ (confUnmC /\ rowC.present /\ ~confExC /\ ~rowC.zombie /\ ~rowC.marker)
           \* process-tree-posix-reconcile.ts:650-657 markerlessInitialGroupPids
           initGrpCNoMarker == pg.pgidSet /\ ~GroupLeaderWasReused(pg.mode, root1, rowR)
                               /\ rowC.present /\ rowC.pgid = "r" /\ ~rowC.zombie /\ ~confExC /\ ~rowC.marker
           compFail == checkCompletion /\ LiveDescAtCompletion(desc1, descMC1, rowC)
           anyFail == obsFailed \/ extraFail \/ unrFail \/ rootMarkerFail \/ pg.sharedFail
                      \/ depFail \/ knownRNoMarker \/ knownCNoMarker \/ confNoMarker
                      \/ initGrpCNoMarker \/ compFail
       IN /\ obsRoot' = root1
          /\ obsDesc' = desc1
          /\ obsDescMarkerConf' = descMC1
          /\ obsRootPgidSet' = pg.pgidSet
          /\ obsRootPgidMode' = pg.mode
          /\ obsUnmarkedRootCand' = nextCand
          /\ obsFailed' = anyFail
          /\ IF nextOkPhase = "observing" THEN
               /\ phase' = "observing"
               /\ ClearSnap
             ELSE
               /\ phase' = nextOkPhase
               /\ snapR' = rowR
               /\ snapC' = rowC
               /\ snapSValid' = sv
               /\ snapConfUnmarkedR' = confUnmR
               /\ snapConfUnmarkedC' = confUnmC
               /\ snapConfExitedR' = confExR
               /\ snapConfExitedC' = confExC
               /\ snapStillPresentR' = FALSE
               /\ snapStillPresentC' = FALSE

\* Helper: start an observation or termination snapshot
StartSnap(isObs, checkCompletion, nextOkPhase, nextRecheckPhase, nextFailPhase) ==
  LET rowR == CurrentRowR
      rowC == CurrentRowC
      sv == sValid
  IN IF StrictProcfs THEN
       ApplyProcfsInspect(rowR, rowC, sv, checkCompletion, nextOkPhase, nextRecheckPhase, nextFailPhase)
     ELSE
       \* ps-darwin: retainRootReuse at acceptPosixSnapshot entry (L248), then check unreadable / suspects
       LET rr == RetainRootReuse(obsRootPgidSet, obsRootPgidMode, obsRoot, rowR)
           unrR == NeedsConfR(obsRoot, rowR, FALSE) /\ rowR.unreadable
           unrC == NeedsConfC(rr.pgidSet, rr.mode, obsRoot, obsDesc, rowR, rowC, FALSE, FALSE) /\ rowC.unreadable
           relR == IsRelevantR(obsRoot, rowR)
           relC == IsRelevantC(rr.pgidSet, rr.mode, obsRoot, obsDesc, rowR, rowC)
                   \/ (relR /\ (obsRoot = 0 \/ obsRoot = rowR.incarn) /\ rowC.present /\ rowC.ppid = "r")
           suspR == relR /\ ~rowR.zombie /\ ~rowR.marker
           suspC == relC /\ ~rowC.zombie /\ ~rowC.marker
       IN IF unrR \/ unrC \/ suspR \/ suspC THEN
            /\ obsRootPgidSet' = rr.pgidSet
            /\ obsRootPgidMode' = rr.mode
            /\ phase' = nextRecheckPhase
            /\ snapR' = rowR
            /\ snapC' = rowC
            /\ snapSValid' = sv
            /\ snapConfUnmarkedR' = FALSE
            /\ snapConfUnmarkedC' = FALSE
            /\ snapConfExitedR' = FALSE
            /\ snapConfExitedC' = FALSE
            /\ snapStillPresentR' = FALSE
            /\ snapStillPresentC' = FALSE
            /\ UNCHANGED <<obsRoot, obsDesc, obsDescMarkerConf,
                           obsUnmarkedRootCand, obsFailed>>
          ELSE
            ApplyPsDarwinFinalize(rr.pgidSet, rr.mode, rowR, rowC, sv, FALSE, FALSE, FALSE, FALSE, FALSE,
                                  checkCompletion, nextOkPhase, nextFailPhase)

\* Periodic observation snapshot (stage = "observation")
BeginObsSnap ==
  /\ phase = "observing"
  /\ obsCount < MaxObsSnaps
  /\ obsCount' = obsCount + 1
  /\ StartSnap(TRUE, FALSE, "observing", "obs_recheck", "observing")
  /\ UNCHANGED <<osVars, termReason, ghostVars>>

\* Step 2 recheck in procfs mode (for observation or termination stage)
\* process-tree-posix-reconcile.ts:386-537
RecheckProcfs(stagePhase, isObs, checkCompletion, nextOkPhase, nextFailPhase) ==
  /\ StrictProcfs
  /\ phase = stagePhase
  /\ LET rawR == CurrentRowR
         rawC == CurrentRowC
         sv == sValid
         \* replacementPids: startTime changed relative to snap1 or known identity
         prevIncR == IF snapR.present THEN snapR.incarn ELSE obsRoot
         prevIncC == IF snapC.present THEN snapC.incarn ELSE obsDesc
         repR == rawR.present /\ prevIncR # 0 /\ rawR.incarn # prevIncR
         repC == rawC.present /\ prevIncC # 0 /\ rawC.incarn # prevIncC
         rowR == [rawR EXCEPT !.replaced = repR]
         rowC == [rawC EXCEPT !.replaced = repC]
     IN IF ~sv THEN
          /\ obsFailed' = TRUE
          /\ phase' = nextFailPhase
          /\ ClearSnap
          /\ UNCHANGED <<osVars, obsRoot, obsDesc, obsDescMarkerConf, obsRootPgidSet,
                         obsRootPgidMode, obsUnmarkedRootCand, obsCount, termReason, ghostVars>>
        ELSE
          LET rr == RetainRootReuse(obsRootPgidSet, obsRootPgidMode, obsRoot, rowR)
              root1 == RefreshRoot(obsRoot, rowR)
              descM == RefreshDescByMarker(obsDesc, rowC)
              desc1 == RefreshDescByParent(root1, descM, rowR, rowC)
              descMC1 == obsDescMarkerConf \/ (rowC.present /\ rowC.marker /\ ~rowC.replaced /\ desc1 = rowC.incarn)
              pg == NextRootPgidState(rr.pgidSet, rr.mode, root1, rowR, rowC)
              depFail == GroupDepartureDetected(pg.pgidSet, pg.mode, pg.unconf, root1, desc1, rowR, rowC)
              negR == NeedsConfR(root1, rowR, FALSE) /\ ~rowR.marker /\ ~rowR.unreadable
              negC == NeedsConfC(pg.pgidSet, pg.mode, root1, desc1, rowR, rowC, FALSE, FALSE)
                      /\ ~rowC.marker /\ ~rowC.unreadable
              compFail == checkCompletion /\ LiveDescAtCompletion(desc1, descMC1, rowC)
              anyFail == obsFailed \/ pg.sharedFail \/ depFail \/ negR \/ negC \/ compFail
              candR == rowR.unreadable /\ NeedsConfR(root1, rowR, FALSE) /\ ~rowR.replaced
              candC == rowC.unreadable /\ NeedsConfC(pg.pgidSet, pg.mode, root1, desc1, rowR, rowC, FALSE, FALSE) /\ ~rowC.replaced
              stillUnrR == NeedsConfR(root1, rowR, FALSE) /\ rowR.unreadable
              stillUnrC == NeedsConfC(pg.pgidSet, pg.mode, root1, desc1, rowR, rowC, FALSE, FALSE) /\ rowC.unreadable
          IN /\ obsRoot' = root1
             /\ obsDesc' = desc1
             /\ obsDescMarkerConf' = descMC1
             /\ obsRootPgidSet' = pg.pgidSet
             /\ obsRootPgidMode' = pg.mode
             /\ UNCHANGED <<osVars, obsUnmarkedRootCand, obsCount, termReason, ghostVars>>
             /\ IF isObs /\ ~anyFail /\ (candR \/ candC) THEN
                  \* Proceeds to settled scoped procfs read for stillPresent candidates
                  /\ obsFailed' = anyFail
                  /\ phase' = "obs_settled"
                  /\ snapR' = rowR
                  /\ snapC' = rowC
                  /\ snapSValid' = sv
                  /\ snapConfUnmarkedR' = FALSE
                  /\ snapConfUnmarkedC' = FALSE
                  /\ snapConfExitedR' = FALSE
                  /\ snapConfExitedC' = FALSE
                  /\ snapStillPresentR' = candR
                  /\ snapStillPresentC' = candC
                ELSE
                  /\ obsFailed' = (anyFail \/ stillUnrR \/ stillUnrC)
                  /\ IF nextOkPhase = "observing" THEN
                       /\ phase' = "observing"
                       /\ ClearSnap
                     ELSE
                       /\ phase' = nextOkPhase
                       /\ snapR' = rowR
                       /\ snapC' = rowC
                       /\ snapSValid' = sv
                       /\ snapConfUnmarkedR' = FALSE
                       /\ snapConfUnmarkedC' = FALSE
                       /\ snapConfExitedR' = FALSE
                       /\ snapConfExitedC' = FALSE
                       /\ snapStillPresentR' = FALSE
                       /\ snapStillPresentC' = FALSE

\* Step 3 settled scoped read in procfs observation (process-tree-posix-reconcile.ts:495-536)
ObsSettledProcfs ==
  /\ StrictProcfs
  /\ phase = "obs_settled"
  /\ LET curR == CurrentRowR
         curC == CurrentRowC
         sv == sValid
     IN IF ~sv THEN
          /\ obsFailed' = TRUE
          /\ phase' = "observing"
          /\ ClearSnap
          /\ UNCHANGED <<osVars, obsRoot, obsDesc, obsDescMarkerConf, obsRootPgidSet,
                         obsRootPgidMode, obsUnmarkedRootCand, obsCount, termReason, ghostVars>>
        ELSE
          LET rr == RetainRootReuse(obsRootPgidSet, obsRootPgidMode, obsRoot, curR)
              sameR == snapStillPresentR /\ curR.present /\ curR.incarn = snapR.incarn
              sameC == snapStillPresentC /\ curC.present /\ curC.incarn = snapC.incarn
              exR == snapStillPresentR /\ (~curR.present \/ (sameR /\ curR.zombie))
              exC == snapStillPresentC /\ (~curC.present \/ (sameC /\ curC.zombie))
              recR == sameR /\ ~curR.zombie /\ curR.marker
              recC == sameC /\ ~curC.zombie /\ curC.marker
              negR == sameR /\ ~curR.zombie /\ ~curR.marker /\ ~curR.unreadable
              negC == sameC /\ ~curC.zombie /\ ~curC.marker /\ ~curC.unreadable
              stillUnrR == NeedsConfR(obsRoot, snapR, exR) /\ snapR.unreadable /\ ~recR
              stillUnrC == NeedsConfC(rr.pgidSet, rr.mode, obsRoot, obsDesc, snapR, snapC, exC, FALSE)
                           /\ snapC.unreadable /\ ~recC
              root1 == IF recR /\ obsRoot = 0 THEN curR.incarn ELSE obsRoot
              desc1 == IF recC /\ (obsDesc = 0 \/ obsDesc = curC.incarn \/ curC.incarn > obsDesc)
                       THEN curC.incarn ELSE obsDesc
              descMC1 == obsDescMarkerConf \/ (recC /\ desc1 = curC.incarn)
              depFail == GroupDepartureDetected(rr.pgidSet, rr.mode, rr.mode = "undef", root1, desc1,
                           IF recR THEN curR ELSE NoRow, IF recC THEN curC ELSE NoRow)
          IN /\ obsRoot' = root1
             /\ obsDesc' = desc1
             /\ obsDescMarkerConf' = descMC1
             /\ obsRootPgidSet' = rr.pgidSet
             /\ obsRootPgidMode' = rr.mode
             /\ obsFailed' = (obsFailed \/ negR \/ negC \/ stillUnrR \/ stillUnrC \/ depFail)
             /\ phase' = "observing"
             /\ ClearSnap
             /\ UNCHANGED <<osVars, obsUnmarkedRootCand, obsCount, termReason, ghostVars>>

\* Step 2 Darwin confirmDarwinMarkers (process-tree-posix-query.ts:437-537 + reconcile.ts:545-586)
RecheckPsDarwin(stagePhase, checkCompletion, nextOkPhase, nextFailPhase) ==
  /\ IsDarwinPs
  /\ phase = stagePhase
  /\ LET curR == CurrentRowR
         curC == CurrentRowC
         sv == sValid
         \* Suspects computed from snap1
         relR == IsRelevantR(obsRoot, snapR)
         relC == IsRelevantC(obsRootPgidSet, obsRootPgidMode, obsRoot, obsDesc, snapR, snapC)
                 \/ (relR /\ (obsRoot = 0 \/ obsRoot = snapR.incarn) /\ snapC.present /\ snapC.ppid = "r")
         suspR == relR /\ ~snapR.zombie /\ ~snapR.marker
         suspC == relC /\ ~snapC.zombie /\ ~snapC.marker
         \* retainRootReuse(state, confirmed) at reconcile.ts:570
         rr == RetainRootReuse(obsRootPgidSet, obsRootPgidMode, obsRoot, curR)
         \* confirmDarwinMarkers updates suspects against current OS row:
         \* if absent or startTime changed -> delete from snapshot.table!
         newR == IF ~suspR THEN snapR
                 ELSE IF ~curR.present \/ curR.incarn # snapR.incarn THEN NoRow
                 ELSE IF curR.zombie THEN [snapR EXCEPT !.zombie = TRUE, !.unreadable = FALSE]
                 ELSE [snapR EXCEPT !.marker = curR.marker, !.unreadable = curR.unreadable]
         newC == IF ~suspC THEN snapC
                 ELSE IF ~curC.present \/ curC.incarn # snapC.incarn THEN NoRow
                 ELSE IF curC.zombie THEN [snapC EXCEPT !.zombie = TRUE, !.unreadable = FALSE]
                 ELSE [snapC EXCEPT !.marker = curC.marker, !.unreadable = curC.unreadable]
         \* Check PGID departure between snap1 and confirmed ps table (reconcile.ts:571-585)
         expPgid == ExpectedPgidExists(rr.pgidSet, rr.mode)
                    \/ (~snapR.present \/ snapR.pgid = "r")
         pgChangedR == expPgid /\ suspR /\ curR.present /\ curR.incarn = snapR.incarn
                       /\ ~curR.zombie /\ curR.pgid # "r"
         pgChangedC == expPgid /\ suspC /\ curC.present /\ curC.incarn = snapC.incarn
                       /\ ~curR.zombie /\ curC.pgid # "r"
     IN /\ ApplyPsDarwinFinalize(rr.pgidSet, rr.mode, newR, newC, sv, FALSE, FALSE, FALSE, FALSE,
                                 pgChangedR \/ pgChangedC, checkCompletion, nextOkPhase, nextFailPhase)
        /\ UNCHANGED <<osVars, obsCount, termReason, ghostVars>>

(* ==================== 3. THREE-STAGE TERMINATION (terminatePosixProcessTree) ==================== *)

\* Enter terminatePosixProcessTree(reason) -> stage 'termination-start'
BeginTerminate(reason) ==
  /\ phase = "observing"
  /\ reason \in {"complete", "abort"}
  /\ termReason' = reason
  /\ StartSnap(FALSE, reason = "complete", "term_sigterm", "term_start_recheck", "done_failed")
  /\ UNCHANGED <<osVars, obsCount, ghostVars>>

\* Stage 1 decision: return if !needsCleanup, else signalOwned(snapshot, SIGTERM)
\* (process-tree-termination.ts:370-400)
TermStartAction ==
  /\ phase = "term_sigterm"
  /\ LET needsCleanup == HasTargets(obsRootPgidSet, obsRootPgidMode, obsRoot, obsDesc, snapR, snapC)
         grpSig == SafelyOwnedGroup(obsRootPgidSet, obsRootPgidMode, obsRoot, obsDesc, snapR, snapC)
         sigR == LiveIdentR(obsRoot, snapR) /\ (~StrictProcfs \/ (snapR.marker /\ ~snapR.replaced))
         sigC == LiveIdentC(obsDesc, snapC) /\ (~StrictProcfs \/ (snapC.marker /\ ~snapC.replaced))
         \* Check if any live provider process in snapshot escaped cleanup when !needsCleanup
         uncleanedProvider ==
           \/ (snapR.present /\ ~snapR.zombie /\ snapR.owner = "provider" /\ (snapR.marker \/ obsRoot = snapR.incarn))
           \/ (snapC.present /\ ~snapC.zombie /\ snapC.owner = "provider" /\ (snapC.marker \/ obsDesc = snapC.incarn))
         liveKnownDescAtComp ==
           termReason = "complete" /\ LiveDescAtCompletion(obsDesc, obsDescMarkerConf, snapC)
     IN IF ~needsCleanup THEN
          IF obsFailed THEN
            /\ phase' = "done_failed"
            /\ ClearSnap
            /\ UNCHANGED <<osVars, obsStateVars, termReason, ghostVars>>
          ELSE
            /\ phase' = "done_confirmed"
            /\ falseConfirmedCleanup' = (falseConfirmedCleanup \/ ~snapSValid \/ uncleanedProvider)
            /\ completedWithLiveDesc' = (completedWithLiveDesc \/ liveKnownDescAtComp)
            /\ ClearSnap
            /\ UNCHANGED <<osVars, obsStateVars, termReason,
                           misdirectedPidSignal, misdirectedGroupSignal, signaledSentinel, groupSignalBadMode>>
        ELSE
          \* signalOwned(snapshot, 'SIGTERM')
          /\ misdirectedGroupSignal' = (misdirectedGroupSignal \/ (grpSig /\ InnocentInGroupR(snapR, snapC)))
          /\ groupSignalBadMode' = (groupSignalBadMode \/ (grpSig /\ obsRootPgidMode \in {"undef", "shared", "reused"}))
          /\ misdirectedPidSignal' = (misdirectedPidSignal
               \/ (sigR /\ (snapR.owner # "provider" \/ (StrictProcfs /\ (~snapR.marker \/ snapR.replaced))))
               \/ (sigC /\ (snapC.owner # "provider" \/ (StrictProcfs /\ (~snapC.marker \/ snapC.replaced)))))
          /\ phase' = "term_kill_wait"
          /\ ClearSnap
          /\ UNCHANGED <<osVars, obsStateVars, termReason, signaledSentinel,
                         falseConfirmedCleanup, completedWithLiveDesc>>

\* Stage 2: take 'termination-kill' snapshot (process-tree-termination.ts:401-406)
TermKillSnap ==
  /\ phase = "term_kill_wait"
  /\ StartSnap(FALSE, FALSE, "term_sigkill", "term_kill_recheck", "done_failed")
  /\ UNCHANGED <<osVars, obsCount, termReason, ghostVars>>

\* Stage 2 action: signalOwned(killSnapshot, 'SIGKILL') (can terminate matching live OS processes)
TermSigkillAction(rKilled, cKilled) ==
  /\ phase = "term_sigkill"
  /\ rKilled \in {FALSE, TRUE}
  /\ cKilled \in {FALSE, TRUE}
  /\ LET grpSig == SafelyOwnedGroup(obsRootPgidSet, obsRootPgidMode, obsRoot, obsDesc, snapR, snapC)
         sigR == LiveIdentR(obsRoot, snapR) /\ (~StrictProcfs \/ (snapR.marker /\ ~snapR.replaced))
         sigC == LiveIdentC(obsDesc, snapC) /\ (~StrictProcfs \/ (snapC.marker /\ ~snapC.replaced))
         rTargeted == (grpSig /\ rAlive /\ rPgid = "r") \/ (sigR /\ rAlive)
         cTargeted == (grpSig /\ cAlive /\ cPgid = "r") \/ (sigC /\ cAlive)
     IN /\ (rKilled => rTargeted)
        /\ (cKilled => cTargeted)
        /\ rAlive' = IF rKilled THEN FALSE ELSE rAlive
        /\ rZombie' = IF rKilled THEN FALSE ELSE rZombie
        /\ rUnreadable' = IF rKilled THEN FALSE ELSE rUnreadable
        /\ cAlive' = IF cKilled THEN FALSE ELSE cAlive
        /\ cZombie' = IF cKilled THEN FALSE ELSE cZombie
        /\ cUnreadable' = IF cKilled THEN FALSE ELSE cUnreadable
        /\ cPpid' = IF rKilled /\ ~cKilled /\ cAlive /\ cPpid = "r" THEN "init" ELSE cPpid
        /\ misdirectedGroupSignal' = (misdirectedGroupSignal \/ (grpSig /\ InnocentInGroupR(snapR, snapC)))
        /\ groupSignalBadMode' = (groupSignalBadMode \/ (grpSig /\ obsRootPgidMode \in {"undef", "shared", "reused"}))
        /\ misdirectedPidSignal' = (misdirectedPidSignal
             \/ (sigR /\ (snapR.owner # "provider" \/ (StrictProcfs /\ (~snapR.marker \/ snapR.replaced))))
             \/ (sigC /\ (snapC.owner # "provider" \/ (StrictProcfs /\ (~snapC.marker \/ snapC.replaced)))))
        /\ phase' = "term_verify_wait"
        /\ ClearSnap
        /\ UNCHANGED <<rIncarn, rOwner, rPgid, rMarker, cIncarn, cOwner, cPgid, cMarker, sValid,
                       obsStateVars, termReason, signaledSentinel,
                       falseConfirmedCleanup, completedWithLiveDesc>>

\* Stage 3: take 'termination-verification' snapshot (process-tree-termination.ts:410-425)
TermVerifySnap ==
  /\ phase = "term_verify_wait"
  /\ StartSnap(FALSE, FALSE, "term_verify_done", "term_verify_recheck", "done_failed")
  /\ UNCHANGED <<osVars, obsCount, termReason, ghostVars>>

\* Stage 3 decision: confirm cleanup iff no remainingIdentities, no liveMarkerPids, and !obsFailed
TermVerifyDecision ==
  /\ phase = "term_verify_done"
  /\ LET remIdent == LiveIdentR(obsRoot, snapR) \/ LiveIdentC(obsDesc, snapC)
         remMarker == (snapR.present /\ snapR.marker /\ ~snapR.zombie)
                      \/ (snapC.present /\ snapC.marker /\ ~snapC.zombie)
         uncleanedProvider ==
           \/ (snapR.present /\ ~snapR.zombie /\ snapR.owner = "provider" /\ (snapR.marker \/ obsRoot = snapR.incarn))
           \/ (snapC.present /\ ~snapC.zombie /\ snapC.owner = "provider" /\ (snapC.marker \/ obsDesc = snapC.incarn))
     IN IF remIdent \/ remMarker \/ obsFailed THEN
          /\ phase' = "done_failed"
          /\ ClearSnap
          /\ UNCHANGED <<osVars, obsStateVars, termReason, ghostVars>>
        ELSE
          /\ phase' = "done_confirmed"
          /\ falseConfirmedCleanup' = (falseConfirmedCleanup \/ ~snapSValid \/ uncleanedProvider)
          /\ ClearSnap
          /\ UNCHANGED <<osVars, obsStateVars, termReason,
                         misdirectedPidSignal, misdirectedGroupSignal, signaledSentinel,
                         groupSignalBadMode, completedWithLiveDesc>>

Next ==
  \/ OsForkProviderChild
  \/ OsChildLeaveGroup
  \/ OsRootLoseMarker
  \/ OsChildLoseMarker
  \/ OsToggleRootUnreadable
  \/ OsToggleChildUnreadable
  \/ OsRootZombie
  \/ OsRootExit
  \/ OsChildZombie
  \/ OsChildExit
  \/ \E pg \in {"r", "other"} : OsReuseRootByInnocent(pg)
  \/ OsInnocentRootForksChild
  \/ OsReuseChildByInnocent
  \/ OsSentinelInvalidated
  \/ BeginObsSnap
  \/ RecheckProcfs("obs_recheck", TRUE, FALSE, "observing", "observing")
  \/ ObsSettledProcfs
  \/ RecheckPsDarwin("obs_recheck", FALSE, "observing", "observing")
  \/ \E reason \in {"complete", "abort"} : BeginTerminate(reason)
  \/ RecheckProcfs("term_start_recheck", FALSE, termReason = "complete", "term_sigterm", "done_failed")
  \/ RecheckPsDarwin("term_start_recheck", termReason = "complete", "term_sigterm", "done_failed")
  \/ TermStartAction
  \/ TermKillSnap
  \/ RecheckProcfs("term_kill_recheck", FALSE, FALSE, "term_sigkill", "done_failed")
  \/ RecheckPsDarwin("term_kill_recheck", FALSE, "term_sigkill", "done_failed")
  \/ \E rk \in {FALSE, TRUE}, ck \in {FALSE, TRUE} : TermSigkillAction(rk, ck)
  \/ TermVerifySnap
  \/ RecheckProcfs("term_verify_recheck", FALSE, FALSE, "term_verify_done", "done_failed")
  \/ RecheckPsDarwin("term_verify_recheck", FALSE, "term_verify_done", "done_failed")
  \/ TermVerifyDecision

Spec == Init /\ [][Next]_vars

(* ==================== SAFETY INVARIANTS ==================== *)

\* 1. Never send per-PID signal to an innocent, wrong-incarnation, or (on procfs) unmarked/replaced process
NoMisdirectedPidSignal == ~misdirectedPidSignal

\* 2. Never send process-group signal (-pgid) when an innocent process occupies pgid "r" in the snapshot
NoMisdirectedGroupSignal == ~misdirectedGroupSignal

\* 3. Never send process-group signal when rootPgidMode is undefined, shared, or reused
NoGroupSignalInBadMode == ~groupSignalBadMode

\* 4. Never target the lease sentinel process
NoSentinelSignaled == ~signaledSentinel

\* 5. Never confirm cleanup while a verified/marked provider process remains live or lease sentinel is invalid,
\*    and never confirm normal completion ("complete") when a known live provider descendant existed at start
NoFalseConfirmedCleanup == ~falseConfirmedCleanup /\ ~completedWithLiveDesc

=============================================================================
