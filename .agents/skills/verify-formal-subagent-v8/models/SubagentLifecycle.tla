-------------------------- MODULE SubagentLifecycle --------------------------
(*
  Faithful formal model of the Agent Subagent Adapter v8 turn-superseding,
  durable answer/draft/binding/recovery persistence, post-answer fault
  preservation, two-step finalization (owner.json -> final.json -> exit),
  two-step terminal observation (openRun owner.json -> observeRun final.json
  & conditional refreshOwner / allowExpired post-exit readFinal), multi-step
  Windows & POSIX stopRun cleanup (detached worker stop, observedWindowsDescendants,
  owner.json refresh & unrecorded-descendant pre-persistence, POSIX live-worker
  owner protection, processes[0] scope fallback & Boolean(scope) honesty),
  and run --resume exclusion protocol:
    - plugins/agent-subagent/commands/scripts/worker.mjs
      (safeSpawn -> identityReady -> owner.json, saveBinding,
       invalidateSupersededTurn, saveAnswer, saveDraft, acceptEvent
       [binding/draft/answer/delivery/result], stopOwnedTree, result downgrade
       & two-step owner.json -> final.json -> exit)
    - plugins/agent-subagent/commands/scripts/runtime/store.mjs
      (confirmedTreeStopped, refreshOwner, needsOwnerRefresh, fixLostTime,
       readExecutionAnswer, saveRecovery, observeRun)
    - plugins/agent-subagent/commands/scripts/runtime/commands.mjs
      (runTask --resume gate, recoverRun, stopRun with allowExpired: true,
       Windows two-phase expired stop & POSIX live-worker/scope fallback)
    - plugins/agent-subagent/commands/scripts/runtime/processes.mjs
      (observedWindowsDescendants, stopOwnedWindowsProcess, stopOwnedTree
       Boolean(scope) honesty & Windows platformOperationFailed recovery)
*)

EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  Recoverers,          \* Finite set of symmetric concurrent read --recover callers, e.g. {r1, r2} or {}
  MaxCrashes,          \* Max worker SIGKILL crashes (e.g. 1)
  EnableObserveAndStop,\* BOOLEAN: TRUE enables full two-step observeRun + multi-step stopRun protocol
  StopPlatform         \* "none" | "posix" | "win32"

Symmetry == Permutations(Recoverers)

Turns == {1, 2}

\* commands.mjs:416,430,470: all observeRun calls in stopRun pass { allowExpired: true }
StopObserveAllowExpired == TRUE

VARIABLES
  \* ---- Ground truth for Execution 1 (OS & backend) ----
  e1WorkerAlive,       \* BOOLEAN
  e1TreeAlive,         \* BOOLEAN: adapter/backend child process tree alive
  workerHasScope,      \* BOOLEAN: owner.json.worker has authoritative scope (win32: FALSE; posix: TRUE/FALSE)
  backendTurn,         \* 1 | 2: latest turn started in the backend
  backendAnswer,       \* [Turns -> {"none", "incomplete", "complete"}]
  faultOccurred,       \* BOOLEAN: post-answer fault / nonzero adapter exit / scratchCleanupFailed
  stopRequested,       \* BOOLEAN: stop.json or deadline requested
  workerStoppedTree,   \* BOOLEAN: worker's stopOwnedTree result

  \* ---- Execution 1 disk files ----
  ownerLocalStopped,   \* BOOLEAN: owner.json.localTreeStopped
  ownerTerminalSet,    \* BOOLEAN: owner.json.terminalAt !== null
  ownerExpired,        \* BOOLEAN: wall clock passed retention TTL since owner.json.terminalAt
  ownerProcState,      \* "empty" | "unscoped" | "scoped": owner.json.processes[] state
  ownerLaunchStarted,  \* BOOLEAN: owner.json.processLaunchStarted (persisted before worker.mjs safeSpawn)
  bindingSession,      \* BOOLEAN: binding.json.sessionId present
  bindingTurn,         \* 0 | 1 | 2: binding.json.turnId (0 = undefined)
  bindingRecoverable,  \* BOOLEAN: binding.json.recoverable
  answerFile,          \* 0 | 1 | 2: answer.md turn content (0 = absent)
  draftFile,           \* 0 | 1 | 2: draft.md turn content (0 = absent)
  recBodyPresent,      \* BOOLEAN: recovered.md exists
  recBodyTurn,         \* 0 | 1 | 2: turn content in recovered.md
  recMetaPresent,      \* BOOLEAN: recovery.json exists
  recMetaTurn,         \* 0 | 1 | 2: turnId in recovery.json
  finalState,          \* "none" | "completed" | "failed" | "cancelled" | "unknown"
  finalAnswerKind,     \* "none" | "complete" | "draft" | "missing"
  finalLocalStopped,   \* BOOLEAN: final.json.localTreeStopped
  stopFile,            \* BOOLEAN: stop.json exists

  \* ---- Worker & caller control state ----
  wPc,                 \* "booting" | "spawning_child" | "recording_child" | "turn1"
                       \* | "inv_clear_binding" | "inv_unlink" | "inv_rebind2"
                       \* | "turn2" | "stopping_tree" | "write_owner" | "write_final_file"
                       \* | "exiting" | "done" | "crashed"
  invMode,             \* "none" | "clear" (delivery unbound) | "rebind2" (binding(turnId=2))
  recPc,               \* [Recoverers -> {"idle", "queried", "wrote_body", "done"}]
  recTargetTurn,       \* [Recoverers -> 0..2]
  e2Started,           \* BOOLEAN: resumed Execution 2 launched
  crashesLeft,         \* 0..MaxCrashes

  \* ---- Two-step openRun -> observeRun reader (store.mjs:573-625) ----
  obsPc,               \* "idle" | "opened" | "check_alive" | "refresh1"
                       \* | "fix_lost" | "read_final2" | "refresh2"
  obsAllowExp,         \* BOOLEAN: observeRun({ allowExpired })
  obsReadOnly,         \* BOOLEAN: observeRun({ readOnly }) (bound on entering fix_lost, exact bisimulation)
  obsTerminalSet,      \* BOOLEAN: cached meta.terminalAt !== null from openRun / refresh
  obsLocalStopped,     \* BOOLEAN: cached meta.localTreeStopped from openRun / refresh
  obsExpired,          \* BOOLEAN: cached expired(meta) from openRun / refresh

  \* ---- Multi-step stopRun caller (commands.mjs:407-514) ----
  stopPc,              \* "idle" | "opened" | "loop" | "win_stop_worker" | "win_recheck_alive"
                       \* | "post_dead_refresh" | "cleanup_gate" | "cleanup_tree"
                       \* | "posix_recheck_alive" | "posix_after_kill"
  stopHasResult,       \* BOOLEAN: run.result !== null
  stopMetaTermSet,     \* BOOLEAN: cached run.meta.terminalAt !== null
  stopMetaLocalStopped,\* BOOLEAN: cached run.meta.localTreeStopped
  stopMetaProcState,   \* "empty" | "unscoped" | "scoped": cached run.meta.processes
  stopMetaLaunchStarted,\* BOOLEAN: cached run.meta.processLaunchStarted === true
  stopSawAlive,        \* BOOLEAN: alive variable in stopRun (commands.mjs:434, 452, 487-489)
  stopUnrecDesc,       \* BOOLEAN: unrecordedWindowsDescendants.length > 0 (commands.mjs:435, 443, 454-459)
  stopWorkerStopErr,   \* BOOLEAN: workerStopError !== null (commands.mjs:444-453)
  stopUsePosixRoot,    \* BOOLEAN: usePosixWorkerRoot (commands.mjs:475-476)
  stopRootHasScope,    \* BOOLEAN: Boolean(root?.scope) (commands.mjs:477, 494)
  stopCleanupStopped,  \* BOOLEAN: primary stopOwnedTree cleanup.stopped (commands.mjs:483)

  \* ---- Ghost observers ----
  invalidatedForTurn2,             \* BOOLEAN: Turn 1 answer/draft unlinked because Turn 2 superseded Turn 1
  everLiveAnswerCurr,              \* BOOLEAN: current backendTurn published live answer.md
  everCompleteCurr,                \* BOOLEAN: current backendTurn ever had EffectiveAnswer.kind = "complete"
  staleTerminalOwnerRead,          \* BOOLEAN: observeRun returned stale/expired terminal owner metadata
  missedPublishedFinalOnAllowExp,  \* BOOLEAN: allowExpired post-exit readFinal skipped published final.json
  stopAbortedExpired,              \* BOOLEAN: stopRun threw runExpired while worker or tree remained alive
  stopFalseConfirmed,              \* BOOLEAN: stopRun returned local_stopped=true while worker or tree alive
  stopOverwroteLiveWorkerOwner,    \* BOOLEAN: stopRun wrote owner.json while worker was still alive
  stopDroppedLiveScope,            \* BOOLEAN: stopRun downgraded recorded authoritative scope while tree alive/unconfirmed
  stopWinTreeWhileWorkerAlive      \* BOOLEAN: Windows stopRun entered stopOwnedTree/jobStop while worker remained alive

vars == <<
  e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
  faultOccurred, stopRequested, workerStoppedTree,
  ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
  bindingSession, bindingTurn, bindingRecoverable,
  answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
  finalState, finalAnswerKind, finalLocalStopped, stopFile,
  wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
  obsPc, obsAllowExp, obsReadOnly, obsTerminalSet, obsLocalStopped, obsExpired,
  stopPc, stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState, stopMetaLaunchStarted,
  stopSawAlive, stopUnrecDesc, stopWorkerStopErr, stopUsePosixRoot, stopRootHasScope, stopCleanupStopped,
  invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
  staleTerminalOwnerRead, missedPublishedFinalOnAllowExp,
  stopAbortedExpired, stopFalseConfirmed, stopOverwroteLiveWorkerOwner, stopDroppedLiveScope, stopWinTreeWhileWorkerAlive
>>

obsVars == <<obsPc, obsAllowExp, obsReadOnly, obsTerminalSet, obsLocalStopped, obsExpired>>
stopVars == <<stopPc, stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState,
              stopMetaLaunchStarted, stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
              stopUsePosixRoot, stopRootHasScope, stopCleanupStopped>>
ghostOwnerVars == <<staleTerminalOwnerRead, missedPublishedFinalOnAllowExp,
                    stopAbortedExpired, stopFalseConfirmed, stopOverwroteLiveWorkerOwner,
                    stopDroppedLiveScope, stopWinTreeWhileWorkerAlive>>

ClearObs ==
  /\ obsPc' = "idle"
  /\ obsAllowExp' = FALSE
  /\ obsReadOnly' = FALSE
  /\ obsTerminalSet' = FALSE
  /\ obsLocalStopped' = FALSE
  /\ obsExpired' = FALSE

ClearStop ==
  /\ stopPc' = "idle"
  /\ stopHasResult' = FALSE
  /\ stopMetaTermSet' = FALSE
  /\ stopMetaLocalStopped' = FALSE
  /\ stopMetaProcState' = "empty"
  /\ stopMetaLaunchStarted' = FALSE
  /\ stopSawAlive' = FALSE
  /\ stopUnrecDesc' = FALSE
  /\ stopWorkerStopErr' = FALSE
  /\ stopUsePosixRoot' = FALSE
  /\ stopRootHasScope' = FALSE
  /\ stopCleanupStopped' = FALSE

\* expired(run.meta, Date.now(), context) for stopRun's cached run.meta
StopMetaExpired == stopMetaTermSet /\ ownerExpired

\* store.mjs:388-390 needsOwnerRefresh(meta, result)
NeedsOwnerRefresh(metaTermSet, metaLocalStopped, resLocalStopped) ==
  (~metaTermSet) \/ (resLocalStopped /\ ~metaLocalStopped)

\* store.mjs:489-502 readExecutionAnswer priority: answer.md > (recovered.md + recovery.json) > draft.md > missing
EffectiveAnswerKind ==
  IF answerFile # 0 THEN "complete"
  ELSE IF recBodyPresent /\ recMetaPresent THEN "complete"
  ELSE IF draftFile # 0 THEN "draft"
  ELSE "missing"

LiveAnswerKind ==
  IF answerFile # 0 THEN "complete" ELSE IF draftFile # 0 THEN "draft" ELSE "missing"

\* Initial workerHasScope: detached Windows worker never holds a job scope (platform.mjs:299);
\* POSIX worker normally captures posix-group scope, or may lack scope (subagent-storage.test.mjs).
InitWorkerScopes ==
  IF ~EnableObserveAndStop THEN {TRUE}
  ELSE IF StopPlatform = "win32" THEN {FALSE}
  ELSE {TRUE, FALSE}

Init ==
  /\ e1WorkerAlive = TRUE
  /\ e1TreeAlive = IF EnableObserveAndStop THEN FALSE ELSE TRUE
  /\ workerHasScope \in InitWorkerScopes
  /\ backendTurn = 1
  /\ backendAnswer = [t \in Turns |-> "none"]
  /\ faultOccurred = FALSE
  /\ stopRequested = FALSE
  /\ workerStoppedTree = FALSE
  /\ ownerLocalStopped = FALSE
  /\ ownerTerminalSet = FALSE
  /\ ownerExpired = FALSE
  /\ ownerProcState = IF EnableObserveAndStop THEN "empty" ELSE "scoped"
  /\ ownerLaunchStarted = IF EnableObserveAndStop THEN FALSE ELSE TRUE
  /\ bindingSession = TRUE
  /\ bindingTurn = 1
  /\ bindingRecoverable = TRUE
  /\ answerFile = 0
  /\ draftFile = 0
  /\ recBodyPresent = FALSE
  /\ recBodyTurn = 0
  /\ recMetaPresent = FALSE
  /\ recMetaTurn = 0
  /\ finalState = "none"
  /\ finalAnswerKind = "none"
  /\ finalLocalStopped = FALSE
  /\ stopFile = FALSE
  /\ wPc = IF EnableObserveAndStop THEN "booting" ELSE "turn1"
  /\ invMode = "none"
  /\ recPc = [r \in Recoverers |-> "idle"]
  /\ recTargetTurn = [r \in Recoverers |-> 0]
  /\ e2Started = FALSE
  /\ crashesLeft = MaxCrashes
  /\ obsPc = "idle"
  /\ obsAllowExp = FALSE
  /\ obsReadOnly = FALSE
  /\ obsTerminalSet = FALSE
  /\ obsLocalStopped = FALSE
  /\ obsExpired = FALSE
  /\ stopPc = "idle"
  /\ stopHasResult = FALSE
  /\ stopMetaTermSet = FALSE
  /\ stopMetaLocalStopped = FALSE
  /\ stopMetaProcState = "empty"
  /\ stopMetaLaunchStarted = FALSE
  /\ stopSawAlive = FALSE
  /\ stopUnrecDesc = FALSE
  /\ stopWorkerStopErr = FALSE
  /\ stopUsePosixRoot = FALSE
  /\ stopRootHasScope = FALSE
  /\ stopCleanupStopped = FALSE
  /\ invalidatedForTurn2 = FALSE
  /\ everLiveAnswerCurr = FALSE
  /\ everCompleteCurr = FALSE
  /\ staleTerminalOwnerRead = FALSE
  /\ missedPublishedFinalOnAllowExp = FALSE
  /\ stopAbortedExpired = FALSE
  /\ stopFalseConfirmed = FALSE
  /\ stopOverwroteLiveWorkerOwner = FALSE
  /\ stopDroppedLiveScope = FALSE
  /\ stopWinTreeWhileWorkerAlive = FALSE

(* ==================== 0. WORKER CHILD LAUNCH & OWNER.JSON REGISTRATION (worker.mjs:430-465, 491-499) ==================== *)

\* worker.mjs:430-431 persist processLaunchStarted=true to owner.json BEFORE calling safeSpawn
WorkerMarkLaunchStarted ==
  /\ EnableObserveAndStop
  /\ e1WorkerAlive /\ wPc = "booting" /\ ~ownerLaunchStarted
  /\ ownerLaunchStarted' = TRUE
  /\ wPc' = "spawning_child"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* worker.mjs:432 safeSpawn: adapter child becomes live in OS AFTER ownerLaunchStarted=true, BEFORE atomicJson(processes) at L467
WorkerSpawnChild ==
  /\ EnableObserveAndStop
  /\ e1WorkerAlive /\ wPc = "spawning_child" /\ ~e1TreeAlive
  /\ e1TreeAlive' = TRUE
  /\ wPc' = "recording_child"
  /\ UNCHANGED <<
       e1WorkerAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* worker.mjs:463-465 await child.identityReady -> if (identity) run.meta.processes = [identity] -> atomicJson(owner.json)
WorkerRecordChild(procState) ==
  /\ EnableObserveAndStop
  /\ e1WorkerAlive /\ wPc = "recording_child"
  /\ procState \in {"scoped", "unscoped", "empty"}
  /\ ownerProcState' = procState
  /\ wPc' = "turn1"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* worker.mjs:491-499 periodic observeTree records child process scope into owner.json while running
WorkerObserveTreeRecordScope ==
  /\ EnableObserveAndStop
  /\ e1WorkerAlive /\ e1TreeAlive /\ wPc \in {"turn1", "turn2"}
  /\ ownerProcState = "empty"
  /\ ownerProcState' = "scoped"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

(* ==================== 1. BACKEND & WORKER NORMAL TURN EXECUTION ==================== *)

BackendProduceTurnOutcome(t, outcome) ==
  /\ e1TreeAlive
  /\ wPc # "recording_child"
  /\ t = backendTurn
  /\ outcome \in {"incomplete", "complete"}
  /\ backendAnswer[t] # "complete"
  /\ backendAnswer' = [backendAnswer EXCEPT ![t] = outcome]
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

WorkerSaveDraft ==
  /\ e1WorkerAlive /\ wPc \in {"turn1", "turn2"}
  /\ LET t == IF wPc = "turn1" THEN 1 ELSE 2
     IN /\ backendAnswer[t] \in {"incomplete", "complete"}
        /\ draftFile # t
        /\ draftFile' = t
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

WorkerSaveAnswer ==
  /\ e1WorkerAlive /\ wPc \in {"turn1", "turn2"}
  /\ LET t == IF wPc = "turn1" THEN 1 ELSE 2
     IN /\ backendAnswer[t] = "complete"
        /\ answerFile # t
        /\ answerFile' = t
        /\ everLiveAnswerCurr' = (everLiveAnswerCurr \/ (t = backendTurn))
        /\ everCompleteCurr' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, ghostOwnerVars>>

(* ==================== 2. TURN 1 -> TURN 2 SUPERSEDING (worker.mjs:201-224, 289-349) ==================== *)

StartTurn2UnboundDelivery ==
  /\ e1WorkerAlive /\ e1TreeAlive /\ wPc = "turn1"
  /\ answerFile = 1
  /\ backendTurn' = 2
  /\ wPc' = "inv_clear_binding"
  /\ invMode' = "clear"
  /\ everLiveAnswerCurr' = FALSE
  /\ everCompleteCurr' = FALSE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars, invalidatedForTurn2, ghostOwnerVars>>

StartTurn2BindingFrame ==
  /\ e1WorkerAlive /\ e1TreeAlive /\ wPc = "turn1"
  /\ bindingTurn = 1
  /\ (answerFile = 1 \/ draftFile = 1)
  /\ backendTurn' = 2
  /\ wPc' = "inv_clear_binding"
  /\ invMode' = "rebind2"
  /\ everLiveAnswerCurr' = FALSE
  /\ everCompleteCurr' = FALSE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars, invalidatedForTurn2, ghostOwnerVars>>

InvalidateStep1ClearBinding ==
  /\ e1WorkerAlive /\ wPc = "inv_clear_binding"
  /\ bindingTurn' = 0
  /\ wPc' = "inv_unlink"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

InvalidateStep2Unlink ==
  /\ e1WorkerAlive /\ wPc = "inv_unlink"
  /\ answerFile' = 0
  /\ draftFile' = 0
  /\ invalidatedForTurn2' = TRUE
  /\ wPc' = IF invMode = "clear" THEN "turn2" ELSE "inv_rebind2"
  /\ invMode' = IF invMode = "clear" THEN "none" ELSE invMode
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

InvalidateStep3RebindTurn2 ==
  /\ e1WorkerAlive /\ wPc = "inv_rebind2"
  /\ bindingTurn' = 2
  /\ wPc' = "turn2"
  /\ invMode' = "none"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

WorkerBindTurn2 ==
  /\ e1WorkerAlive /\ wPc = "turn2" /\ bindingTurn = 0
  /\ bindingTurn' = 2
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

(* ==================== 3. FAULTS, TWO-STEP FINALIZATION, EXPIRY & CRASH ==================== *)

WorkerEncounterFault ==
  /\ e1WorkerAlive /\ wPc \in {"turn1", "turn2"}
  /\ ~faultOccurred
  /\ faultOccurred' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* Used when EnableObserveAndStop = FALSE (abstract stop.json request in core/recovery profiles)
ParentRequestStopAbstract ==
  /\ ~EnableObserveAndStop
  /\ ~stopFile /\ finalState = "none"
  /\ stopFile' = TRUE
  /\ stopRequested' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

WorkerBeginShutdown ==
  /\ e1WorkerAlive /\ wPc \in {"booting", "spawning_child", "turn1", "turn2"}
  /\ wPc' = "stopping_tree"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* worker.mjs:513-518 stopOwnedTree (if !child?.pid => stopped=true; else honors Boolean(scope))
WorkerStopTree(succeeded) ==
  /\ e1WorkerAlive /\ wPc = "stopping_tree"
  /\ succeeded \in {TRUE, FALSE}
  /\ IF ~e1TreeAlive /\ ownerProcState = "empty" THEN
       /\ succeeded = TRUE
       /\ workerStoppedTree' = TRUE
       /\ UNCHANGED <<e1TreeAlive, ownerProcState>>
     ELSE
       /\ (succeeded => ownerProcState # "unscoped")
       /\ workerStoppedTree' = succeeded
       /\ e1TreeAlive' = IF succeeded THEN FALSE ELSE e1TreeAlive
       /\ ownerProcState' = IF succeeded /\ ownerProcState = "empty" THEN "scoped" ELSE ownerProcState
  /\ wPc' = "write_owner"
  /\ UNCHANGED <<
       e1WorkerAlive, workerHasScope, backendTurn, backendAnswer, faultOccurred, stopRequested,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* worker.mjs:564-585 Step 1: commit owner.json (localTreeStopped + terminalAt) BEFORE final.json
WorkerWriteOwner ==
  /\ e1WorkerAlive /\ wPc = "write_owner"
  /\ ownerLocalStopped' = workerStoppedTree
  /\ ownerTerminalSet' = TRUE
  /\ wPc' = "write_final_file"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* worker.mjs:535-586 Step 2: publish final.json AFTER owner.json (worker still alive until exit)
WorkerWriteFinal ==
  /\ e1WorkerAlive /\ wPc = "write_final_file"
  /\ LET canComplete == (~faultOccurred) /\ workerStoppedTree /\ (~stopRequested) /\ (answerFile # 0)
         st == IF canComplete THEN "completed"
               ELSE IF stopRequested /\ workerStoppedTree /\ ~faultOccurred THEN "cancelled"
               ELSE "unknown"
     IN /\ finalState' = st
        /\ finalAnswerKind' = LiveAnswerKind
        /\ finalLocalStopped' = workerStoppedTree
        /\ wPc' = "exiting"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       stopFile, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* worker.mjs:587-598 Step 3: worker finishes terminal snapshot and exits
WorkerExit ==
  /\ e1WorkerAlive /\ wPc = "exiting"
  /\ e1WorkerAlive' = FALSE
  /\ wPc' = "done"
  /\ UNCHANGED <<
       e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* Wall clock advances past retention TTL once terminalAt is committed in owner.json
OwnerTimeExpire ==
  /\ EnableObserveAndStop
  /\ ownerTerminalSet /\ ~ownerExpired
  /\ ownerExpired' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* Worker SIGKILL at any live point before final.json is published (including recording_child & after owner.json!)
WorkerCrash ==
  /\ e1WorkerAlive /\ crashesLeft > 0
  /\ wPc \notin {"done", "crashed", "exiting"}
  /\ e1WorkerAlive' = FALSE
  /\ wPc' = "crashed"
  /\ crashesLeft' = crashesLeft - 1
  /\ UNCHANGED <<
       e1TreeAlive, workerHasScope, backendTurn, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* Used when EnableObserveAndStop = FALSE (abstract workerLost write in core/recovery profiles)
ObserveRunWorkerLostAbstract ==
  /\ ~EnableObserveAndStop
  /\ ~e1WorkerAlive /\ finalState = "none"
  /\ ownerTerminalSet' = TRUE
  /\ finalState' = "unknown"
  /\ finalAnswerKind' = LiveAnswerKind
  /\ finalLocalStopped' = ownerLocalStopped
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       stopFile, wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

(* ==================== 4. TWO-STEP OPEN -> OBSERVE (store.mjs:573-625) ==================== *)

\* Step 1 (openRun + store.mjs:574): read owner.json and check initial expiry when !allowExpired
ObsOpen(allowExp) ==
  /\ EnableObserveAndStop
  /\ obsPc = "idle"
  /\ allowExp \in {FALSE, TRUE}
  /\ (allowExp \/ ~ownerExpired)
  /\ obsPc' = "opened"
  /\ obsAllowExp' = allowExp
  /\ obsReadOnly' = FALSE
  /\ obsTerminalSet' = ownerTerminalSet
  /\ obsLocalStopped' = ownerLocalStopped
  /\ obsExpired' = ownerExpired
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* Step 2 (store.mjs:580-585): first readFinal; if present and needsOwnerRefresh, proceed to refreshOwner
ObsReadFinal1 ==
  /\ obsPc = "opened"
  /\ IF finalState # "none" THEN
       IF NeedsOwnerRefresh(obsTerminalSet, obsLocalStopped, finalLocalStopped) THEN
         /\ obsPc' = "refresh1"
         /\ UNCHANGED <<obsAllowExp, obsReadOnly, obsTerminalSet, obsLocalStopped, obsExpired,
                        staleTerminalOwnerRead>>
       ELSE
         /\ staleTerminalOwnerRead' = (staleTerminalOwnerRead
              \/ (~obsTerminalSet /\ ownerTerminalSet)
              \/ (~obsLocalStopped /\ finalLocalStopped /\ ownerLocalStopped)
              \/ (~obsAllowExp /\ obsExpired))
         /\ ClearObs
     ELSE
       /\ obsPc' = "check_alive"
       /\ UNCHANGED <<obsAllowExp, obsReadOnly, obsTerminalSet, obsLocalStopped, obsExpired,
                      staleTerminalOwnerRead>>
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       missedPublishedFinalOnAllowExp, stopAbortedExpired, stopFalseConfirmed,
       stopOverwroteLiveWorkerOwner, stopDroppedLiveScope, stopWinTreeWhileWorkerAlive>>

\* Step 2b (store.mjs:585-586): refreshOwner after first readFinal, then enforce expiry if !allowExpired
ObsRefresh1 ==
  /\ obsPc = "refresh1"
  /\ IF ~obsAllowExp /\ ownerExpired THEN
       /\ ClearObs
       /\ UNCHANGED staleTerminalOwnerRead
     ELSE
       /\ staleTerminalOwnerRead' = (staleTerminalOwnerRead
            \/ (~ownerTerminalSet /\ finalState # "none")
            \/ (~obsAllowExp /\ ownerExpired))
       /\ ClearObs
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       missedPublishedFinalOnAllowExp, stopAbortedExpired, stopFalseConfirmed,
       stopOverwroteLiveWorkerOwner, stopDroppedLiveScope, stopWinTreeWhileWorkerAlive>>

\* Step 3 (store.mjs:588): !result && !expired(current.meta) && !isWorkerAlive()
ObsCheckAlive(readOnly) ==
  /\ obsPc = "check_alive"
  /\ readOnly \in {FALSE, TRUE}
  /\ IF ~obsExpired /\ ~e1WorkerAlive THEN
       /\ obsPc' = "fix_lost"
       /\ obsReadOnly' = readOnly
       /\ UNCHANGED <<obsAllowExp, obsTerminalSet, obsLocalStopped, obsExpired>>
     ELSE
       /\ readOnly = FALSE  \* canonicalize exit branch
       /\ ClearObs
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* Step 4 (store.mjs:392-402, 589-590): fixLostTime (non-mutating) + checkExpiry if !allowExpired
ObsFixLostTime ==
  /\ obsPc = "fix_lost"
  /\ LET refreshed == ~obsTerminalSet
         diskTerm == IF refreshed THEN ownerTerminalSet ELSE obsTerminalSet
         diskStop == IF refreshed THEN ownerLocalStopped ELSE obsLocalStopped
         diskExp == IF refreshed THEN ownerExpired ELSE obsExpired
         willStamp == refreshed /\ ~ownerTerminalSet /\ ~obsReadOnly
         newTerm == diskTerm \/ willStamp
     IN /\ ownerTerminalSet' = (ownerTerminalSet \/ willStamp)
        /\ IF ~obsAllowExp /\ diskExp THEN
             ClearObs
           ELSE
             /\ obsPc' = "read_final2"
             /\ obsTerminalSet' = newTerm
             /\ obsLocalStopped' = diskStop
             /\ obsExpired' = diskExp
             /\ UNCHANGED <<obsAllowExp, obsReadOnly>>
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* Step 5 (store.mjs:592-617): unconditional post-exit readFinal (even under allowExpired + expired),
\* conditional second refreshOwner, or workerLost synthesis / disk publication when !readOnly && !expired
ObsReadFinal2 ==
  /\ obsPc = "read_final2"
  /\ LET sawFinal == (finalState # "none")
         needsRef == NeedsOwnerRefresh(obsTerminalSet, obsLocalStopped, finalLocalStopped)
     IN IF sawFinal THEN
          IF needsRef THEN
            /\ obsPc' = "refresh2"
            /\ UNCHANGED <<obsAllowExp, obsReadOnly, obsTerminalSet, obsLocalStopped, obsExpired,
                           finalState, finalAnswerKind, finalLocalStopped,
                           staleTerminalOwnerRead, missedPublishedFinalOnAllowExp>>
          ELSE
            /\ staleTerminalOwnerRead' = (staleTerminalOwnerRead
                 \/ (~obsTerminalSet /\ ownerTerminalSet)
                 \/ (~obsLocalStopped /\ finalLocalStopped /\ ownerLocalStopped)
                 \/ (~obsAllowExp /\ obsExpired))
            /\ ClearObs
            /\ UNCHANGED <<finalState, finalAnswerKind, finalLocalStopped,
                           missedPublishedFinalOnAllowExp>>
        ELSE
          /\ missedPublishedFinalOnAllowExp' = (missedPublishedFinalOnAllowExp \/ (finalState # "none"))
          /\ staleTerminalOwnerRead' = (staleTerminalOwnerRead \/ (~obsAllowExp /\ obsExpired))
          /\ IF ~obsExpired /\ ~obsReadOnly THEN
               /\ finalState' = "unknown"
               /\ finalAnswerKind' = LiveAnswerKind
               /\ finalLocalStopped' = obsLocalStopped
             ELSE
               UNCHANGED <<finalState, finalAnswerKind, finalLocalStopped>>
          /\ ClearObs
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       stopFile, wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       stopAbortedExpired, stopFalseConfirmed, stopOverwroteLiveWorkerOwner,
       stopDroppedLiveScope, stopWinTreeWhileWorkerAlive>>

\* Step 5b (store.mjs:593-595): refreshOwner after second readFinal
ObsRefresh2 ==
  /\ obsPc = "refresh2"
  /\ IF ~obsAllowExp /\ ownerExpired THEN
       /\ ClearObs
       /\ UNCHANGED staleTerminalOwnerRead
     ELSE
       /\ staleTerminalOwnerRead' = (staleTerminalOwnerRead
            \/ (~ownerTerminalSet /\ finalState # "none")
            \/ (~obsAllowExp /\ ownerExpired))
       /\ ClearObs
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       missedPublishedFinalOnAllowExp, stopAbortedExpired, stopFalseConfirmed,
       stopOverwroteLiveWorkerOwner, stopDroppedLiveScope, stopWinTreeWhileWorkerAlive>>

(* ==================== 5. READ --RECOVER (commands.mjs:293-339, store.mjs:504-531) ==================== *)

RecoverQueryBackend(r) ==
  /\ recPc[r] = "idle"
  /\ EffectiveAnswerKind # "complete"
  /\ ~e1WorkerAlive
  /\ bindingRecoverable /\ bindingSession
  /\ bindingTurn # 0
  /\ backendAnswer[bindingTurn] = "complete"
  /\ recTargetTurn' = [recTargetTurn EXCEPT ![r] = bindingTurn]
  /\ recPc' = [recPc EXCEPT ![r] = "queried"]
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

RecoverWriteBody(r) ==
  /\ recPc[r] = "queried"
  /\ EffectiveAnswerKind # "complete"
  /\ ~e1WorkerAlive
  /\ (bindingTurn = 0 \/ recTargetTurn[r] = bindingTurn)
  /\ recBodyPresent' = TRUE
  /\ recBodyTurn' = recTargetTurn[r]
  /\ recPc' = [recPc EXCEPT ![r] = "wrote_body"]
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

RecoverWriteMeta(r) ==
  /\ recPc[r] = "wrote_body"
  /\ recMetaPresent' = TRUE
  /\ recMetaTurn' = recTargetTurn[r]
  /\ recPc' = [recPc EXCEPT ![r] = "done"]
  /\ everCompleteCurr' = (everCompleteCurr \/ (recTargetTurn[r] = backendTurn))
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, ghostOwnerVars>>

RecoverCrash(r) ==
  /\ recPc[r] \in {"queried", "wrote_body"}
  /\ recPc' = [recPc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

(* ==================== 6. MULTI-STEP STOP RUN & RUN --RESUME (commands.mjs:102-125, 407-514; processes.mjs:219-313) ==================== *)

\* Used when EnableObserveAndStop = FALSE (abstract orphan tree cleanup in core/recovery profiles)
StopCleanupOrphanTreeAbstract(succeeded) ==
  /\ ~EnableObserveAndStop
  /\ ~e1WorkerAlive
  /\ ~(ownerLocalStopped /\ ~e1TreeAlive)
  /\ succeeded \in {TRUE, FALSE}
  /\ e1TreeAlive' = IF succeeded THEN FALSE ELSE e1TreeAlive
  /\ ownerLocalStopped' = succeeded
  /\ UNCHANGED <<
       e1WorkerAlive, workerHasScope, backendTurn, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* commands.mjs:408 openRun in stopRun
StopOpen ==
  /\ EnableObserveAndStop
  /\ stopPc = "idle"
  /\ stopPc' = "opened"
  /\ stopHasResult' = FALSE
  /\ stopMetaTermSet' = ownerTerminalSet
  /\ stopMetaLocalStopped' = ownerLocalStopped
  /\ stopMetaProcState' = ownerProcState
  /\ stopMetaLaunchStarted' = ownerLaunchStarted
  /\ stopSawAlive' = FALSE
  /\ stopUnrecDesc' = FALSE
  /\ stopWorkerStopErr' = FALSE
  /\ stopUsePosixRoot' = FALSE
  /\ stopRootHasScope' = FALSE
  /\ stopCleanupStopped' = FALSE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* commands.mjs:415-420 initial observeRun({ allowExpired: true }) & stop.json publication
StopInitialObserve ==
  /\ stopPc = "opened"
  /\ IF ~StopMetaExpired THEN
       IF finalState # "none" THEN
         IF ~StopObserveAllowExpired /\ ownerExpired THEN
           /\ stopAbortedExpired' = (stopAbortedExpired \/ e1WorkerAlive \/ e1TreeAlive)
           /\ ClearStop
           /\ UNCHANGED <<ownerTerminalSet, finalState, finalAnswerKind, finalLocalStopped,
                          stopFile, stopRequested>>
         ELSE
           /\ stopPc' = "loop"
           /\ stopHasResult' = TRUE
           /\ stopMetaTermSet' = ownerTerminalSet
           /\ stopMetaLocalStopped' = ownerLocalStopped
           /\ stopMetaProcState' = ownerProcState
           /\ stopMetaLaunchStarted' = ownerLaunchStarted
           /\ UNCHANGED <<stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                          stopUsePosixRoot, stopRootHasScope, stopCleanupStopped,
                          ownerTerminalSet, finalState, finalAnswerKind, finalLocalStopped,
                          stopFile, stopRequested, stopAbortedExpired>>
       ELSE IF ~e1WorkerAlive THEN
         LET willStamp == ~ownerTerminalSet
         IN IF ~StopObserveAllowExpired /\ ownerExpired THEN
              /\ ownerTerminalSet' = (ownerTerminalSet \/ willStamp)
              /\ stopAbortedExpired' = (stopAbortedExpired \/ e1WorkerAlive \/ e1TreeAlive)
              /\ ClearStop
              /\ UNCHANGED <<finalState, finalAnswerKind, finalLocalStopped, stopFile, stopRequested>>
            ELSE
              /\ ownerTerminalSet' = (ownerTerminalSet \/ willStamp)
              /\ IF ~ownerExpired THEN
                   /\ finalState' = "unknown"
                   /\ finalAnswerKind' = LiveAnswerKind
                   /\ finalLocalStopped' = ownerLocalStopped
                   /\ stopHasResult' = TRUE
                 ELSE
                   /\ UNCHANGED <<finalState, finalAnswerKind, finalLocalStopped>>
                   /\ stopHasResult' = FALSE
              /\ stopPc' = "loop"
              /\ stopMetaTermSet' = (ownerTerminalSet \/ willStamp)
              /\ stopMetaLocalStopped' = ownerLocalStopped
              /\ stopMetaProcState' = ownerProcState
              /\ stopMetaLaunchStarted' = ownerLaunchStarted
              /\ UNCHANGED <<stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                             stopUsePosixRoot, stopRootHasScope, stopCleanupStopped,
                             stopFile, stopRequested, stopAbortedExpired>>
       ELSE
         \* Live worker & no final.json: write stop.json
         /\ stopFile' = TRUE
         /\ stopRequested' = TRUE
         /\ stopPc' = "loop"
         /\ UNCHANGED <<ownerTerminalSet, finalState, finalAnswerKind, finalLocalStopped,
                        stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState,
                        stopMetaLaunchStarted, stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                        stopUsePosixRoot, stopRootHasScope, stopCleanupStopped,
                        stopAbortedExpired>>
     ELSE
       /\ stopPc' = "loop"
       /\ UNCHANGED <<ownerTerminalSet, finalState, finalAnswerKind, finalLocalStopped,
                      stopFile, stopRequested, stopHasResult, stopMetaTermSet,
                      stopMetaLocalStopped, stopMetaProcState, stopMetaLaunchStarted,
                      stopSawAlive, stopUnrecDesc,
                      stopWorkerStopErr, stopUsePosixRoot, stopRootHasScope, stopCleanupStopped,
                      stopAbortedExpired>>
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, workerStoppedTree,
       ownerLocalStopped, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       staleTerminalOwnerRead, missedPublishedFinalOnAllowExp, stopFalseConfirmed,
       stopOverwroteLiveWorkerOwner, stopDroppedLiveScope, stopWinTreeWhileWorkerAlive>>

\* commands.mjs:423-432 loop iteration: refreshOwner + optional observeRun({ allowExpired: true })
StopLoopRefresh ==
  /\ stopPc = "loop"
  /\ ~StopMetaExpired /\ ~stopHasResult
  /\ IF ownerExpired THEN
       /\ stopMetaTermSet' = ownerTerminalSet
       /\ stopMetaLocalStopped' = ownerLocalStopped
       /\ stopMetaProcState' = ownerProcState
       /\ stopMetaLaunchStarted' = ownerLaunchStarted
       /\ UNCHANGED <<stopPc, stopHasResult, stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                      stopUsePosixRoot, stopRootHasScope, stopCleanupStopped>>
     ELSE IF finalState # "none" THEN
       /\ stopHasResult' = TRUE
       /\ stopMetaTermSet' = ownerTerminalSet
       /\ stopMetaLocalStopped' = ownerLocalStopped
       /\ stopMetaProcState' = ownerProcState
       /\ stopMetaLaunchStarted' = ownerLaunchStarted
       /\ UNCHANGED <<stopPc, stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                      stopUsePosixRoot, stopRootHasScope, stopCleanupStopped>>
     ELSE
       /\ stopMetaTermSet' = ownerTerminalSet
       /\ stopMetaLocalStopped' = ownerLocalStopped
       /\ stopMetaProcState' = ownerProcState
       /\ stopMetaLaunchStarted' = ownerLaunchStarted
       /\ UNCHANGED <<stopPc, stopHasResult, stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                      stopUsePosixRoot, stopRootHasScope, stopCleanupStopped>>
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* commands.mjs:434-465 post-loop workerAlive check & branch to Windows Phase 1, dead-worker Windows descendant scan, or cleanup gate
StopPostLoopAlive(pidReused) ==
  /\ stopPc = "loop"
  /\ pidReused \in {FALSE, TRUE}
  /\ LET alive == e1WorkerAlive
     IN IF alive /\ StopPlatform = "win32" /\ StopMetaExpired THEN
          \* Windows expired Phase 1: snapshot live descendants while worker identity is verified
          /\ pidReused = FALSE
          /\ stopPc' = "win_stop_worker"
          /\ stopSawAlive' = TRUE
          /\ stopUnrecDesc' = e1TreeAlive
          /\ stopWorkerStopErr' = FALSE
        ELSE IF ~alive THEN
          \* Dead worker: on Windows, scan observedWindowsDescendants when worker PID was not reused
          /\ (StopPlatform # "win32" => pidReused = FALSE)
          /\ stopPc' = "post_dead_refresh"
          /\ stopSawAlive' = FALSE
          /\ stopUnrecDesc' = IF StopPlatform = "win32" /\ ~pidReused THEN e1TreeAlive ELSE FALSE
          /\ stopWorkerStopErr' = FALSE
        ELSE
          \* Live worker on POSIX or non-expired Windows: skips if (!alive)
          /\ pidReused = FALSE
          /\ stopPc' = "cleanup_gate"
          /\ stopSawAlive' = TRUE
          /\ stopUnrecDesc' = FALSE
          /\ stopWorkerStopErr' = FALSE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState, stopMetaLaunchStarted,
       stopUsePosixRoot, stopRootHasScope, stopCleanupStopped,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* commands.mjs:444-450 Windows Phase 1a: stopOwnedWindowsProcess(worker, token)
\* Outcomes: "killed" (terminates worker), "unowned_or_false" (returns false),
\* "native_err" (throws platformOperationFailed, caught into workerStopError; worker may stay alive or exit concurrently)
StopWinKillWorker(outcome) ==
  /\ stopPc = "win_stop_worker"
  /\ outcome \in {"killed", "unowned_or_false", "native_err"}
  /\ IF outcome = "killed" THEN
       /\ e1WorkerAlive' = FALSE
       /\ wPc' = IF wPc \in {"done", "crashed"} THEN wPc ELSE "crashed"
       /\ stopWorkerStopErr' = FALSE
     ELSE IF outcome = "unowned_or_false" THEN
       /\ UNCHANGED <<e1WorkerAlive, wPc>>
       /\ stopWorkerStopErr' = FALSE
     ELSE
       /\ UNCHANGED <<e1WorkerAlive, wPc>>
       /\ stopWorkerStopErr' = TRUE
  /\ stopPc' = "win_recheck_alive"
  /\ UNCHANGED <<
       e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState, stopMetaLaunchStarted,
       stopSawAlive, stopUnrecDesc, stopUsePosixRoot, stopRootHasScope, stopCleanupStopped,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* commands.mjs:451-459 Windows Phase 1b: recheck workerAlive, rethrow if alive && workerStopError,
\* otherwise take second observedWindowsDescendants snapshot if !alive && !pidReused
StopWinRecheckAlive(pidReused) ==
  /\ stopPc = "win_recheck_alive"
  /\ pidReused \in {FALSE, TRUE}
  /\ LET alive == e1WorkerAlive
     IN IF alive /\ stopWorkerStopErr THEN
          \* Rethrow platformOperationFailed without touching owner.json or calling jobStop
          /\ pidReused = FALSE
          /\ ClearStop
        ELSE IF ~alive THEN
          /\ stopPc' = "post_dead_refresh"
          /\ stopSawAlive' = FALSE
          /\ stopUnrecDesc' = IF ~pidReused THEN (stopUnrecDesc \/ e1TreeAlive) ELSE stopUnrecDesc
          /\ stopWorkerStopErr' = FALSE
          /\ UNCHANGED <<stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState,
                         stopMetaLaunchStarted, stopUsePosixRoot, stopRootHasScope, stopCleanupStopped>>
        ELSE
          \* Still alive without error (unowned worker or processStop returned false): skips if (!alive)
          /\ pidReused = FALSE
          /\ stopPc' = "cleanup_gate"
          /\ stopSawAlive' = TRUE
          /\ stopWorkerStopErr' = FALSE
          /\ UNCHANGED <<stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState,
                         stopMetaLaunchStarted, stopUnrecDesc, stopUsePosixRoot, stopRootHasScope, stopCleanupStopped>>
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

\* commands.mjs:461-471 post-exit refreshOwner, Windows unrecorded-descendant pre-persist to owner.json,
\* and optional non-expired observeRun({ allowExpired: true })
StopPostDeadRefresh ==
  /\ stopPc = "post_dead_refresh"
  /\ LET prePersist == (ownerProcState = "empty" /\ stopUnrecDesc)
         newProcState == IF prePersist THEN "unscoped" ELSE ownerProcState
         newLocalStopped == IF prePersist THEN FALSE ELSE ownerLocalStopped
         needsObserve == (~stopHasResult) /\ (~ownerExpired)
         willStamp == needsObserve /\ ~ownerTerminalSet /\ finalState = "none"
         writesLost == needsObserve /\ finalState = "none"
     IN /\ ownerProcState' = newProcState
        /\ ownerLocalStopped' = newLocalStopped
        /\ ownerTerminalSet' = (ownerTerminalSet \/ willStamp)
        /\ IF writesLost THEN
             /\ finalState' = "unknown"
             /\ finalAnswerKind' = LiveAnswerKind
             /\ finalLocalStopped' = newLocalStopped
           ELSE
             UNCHANGED <<finalState, finalAnswerKind, finalLocalStopped>>
        /\ stopPc' = "cleanup_gate"
        /\ stopHasResult' = (stopHasResult \/ (needsObserve /\ (finalState # "none" \/ writesLost)))
        /\ stopMetaTermSet' = (ownerTerminalSet \/ willStamp)
        /\ stopMetaLocalStopped' = newLocalStopped
        /\ stopMetaProcState' = newProcState
        /\ stopMetaLaunchStarted' = ownerLaunchStarted
        /\ stopOverwroteLiveWorkerOwner' = (stopOverwroteLiveWorkerOwner \/ (prePersist /\ e1WorkerAlive))
        /\ stopDroppedLiveScope' = (stopDroppedLiveScope \/ (ownerProcState = "scoped" /\ newProcState # "scoped"))
        /\ UNCHANGED <<stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                       stopUsePosixRoot, stopRootHasScope, stopCleanupStopped>>
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerExpired, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       stopFile, wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       staleTerminalOwnerRead, missedPublishedFinalOnAllowExp,
       stopAbortedExpired, stopFalseConfirmed, stopWinTreeWhileWorkerAlive>>

\* commands.mjs:472-479, 502-507 confirmedTreeStopped & cleanup root selection gate
StopCleanupGate ==
  /\ stopPc = "cleanup_gate"
  /\ LET isExp == StopMetaExpired
         \* store.mjs:371-380 confirmedTreeStopped checks localTreeStopped & [meta.worker, ...meta.processes]
         confirmed == (~stopSawAlive) /\ stopMetaLocalStopped
                      /\ (stopMetaProcState = "empty" \/ ~e1TreeAlive)
         canEnterCleanup == (~confirmed) /\ ((~stopSawAlive) \/ (isExp /\ StopPlatform = "posix"))
         usePosix == StopPlatform = "posix"
                     /\ IF isExp
                        THEN (stopSawAlive \/ workerHasScope \/ stopMetaProcState # "scoped")
                        ELSE (~stopSawAlive /\ workerHasScope /\ stopMetaProcState # "scoped")
         hasRoot == IF usePosix THEN TRUE ELSE (stopMetaProcState # "empty")
         rootHasScope == IF usePosix THEN workerHasScope ELSE (stopMetaProcState = "scoped")
     IN IF confirmed THEN
          /\ stopFalseConfirmed' = (stopFalseConfirmed \/ e1WorkerAlive \/ e1TreeAlive)
          /\ ClearStop
          /\ UNCHANGED <<ownerLocalStopped, stopOverwroteLiveWorkerOwner, stopWinTreeWhileWorkerAlive>>
        ELSE IF canEnterCleanup THEN
          IF hasRoot THEN
            /\ stopPc' = "cleanup_tree"
            /\ stopUsePosixRoot' = usePosix
            /\ stopRootHasScope' = rootHasScope
            /\ stopWinTreeWhileWorkerAlive' = (stopWinTreeWhileWorkerAlive \/ (StopPlatform = "win32" /\ e1WorkerAlive))
            /\ UNCHANGED <<ownerLocalStopped, stopHasResult, stopMetaTermSet, stopMetaLocalStopped,
                           stopMetaProcState, stopMetaLaunchStarted, stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                           stopCleanupStopped, stopFalseConfirmed, stopOverwroteLiveWorkerOwner>>
          ELSE
            \* commands.mjs:510 else stopped = !alive && run.meta.processes.length === 0 && !run.meta.processLaunchStarted
            LET stopped == (~stopSawAlive) /\ (stopMetaProcState = "empty") /\ (~stopMetaLaunchStarted)
                persist == ~stopSawAlive
            IN /\ ownerLocalStopped' = IF persist THEN stopped ELSE ownerLocalStopped
               /\ stopOverwroteLiveWorkerOwner' = (stopOverwroteLiveWorkerOwner \/ (persist /\ e1WorkerAlive))
               /\ stopFalseConfirmed' = (stopFalseConfirmed \/ (stopped /\ (e1WorkerAlive \/ e1TreeAlive)))
               /\ UNCHANGED stopWinTreeWhileWorkerAlive
               /\ ClearStop
        ELSE
          \* Live worker on Windows or non-expired 30s timeout: returns local_stopped=false without writing owner.json
          /\ ClearStop
          /\ UNCHANGED <<ownerLocalStopped, stopFalseConfirmed, stopOverwroteLiveWorkerOwner, stopWinTreeWhileWorkerAlive>>
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       staleTerminalOwnerRead, missedPublishedFinalOnAllowExp,
       stopAbortedExpired, stopDroppedLiveScope>>

\* commands.mjs:482-506 primary stopOwnedTree execution (processes.mjs:250-313)
StopCleanupPrimary(killedWorker, killedTree, threwNativeErr) ==
  /\ stopPc = "cleanup_tree"
  /\ killedWorker \in {FALSE, TRUE}
  /\ killedTree \in {FALSE, TRUE}
  /\ threwNativeErr \in {FALSE, TRUE}
  /\ (threwNativeErr => StopPlatform = "win32" /\ ~killedWorker /\ ~killedTree)
  /\ (killedWorker => stopUsePosixRoot /\ e1WorkerAlive)
  /\ (killedTree => e1TreeAlive)
  /\ IF threwNativeErr THEN
       \* Windows stopOwnedTree threw platformOperationFailed (e.g. Test 9): aborts without overwriting owner.json
       /\ ClearStop
       /\ UNCHANGED <<e1WorkerAlive, e1TreeAlive, wPc, ownerLocalStopped, ownerProcState,
                      stopFalseConfirmed, stopOverwroteLiveWorkerOwner, stopDroppedLiveScope>>
     ELSE
       LET newWorkerAlive == IF killedWorker THEN FALSE ELSE e1WorkerAlive
           newTreeAlive == IF killedTree THEN FALSE ELSE e1TreeAlive
           \* processes.mjs:271,304 Boolean(scope) honesty: never confirms stopped without authoritative scope
           cleanupStopped == stopRootHasScope /\ (~newWorkerAlive) /\ (~newTreeAlive)
       IN /\ e1WorkerAlive' = newWorkerAlive
          /\ e1TreeAlive' = newTreeAlive
          /\ wPc' = IF killedWorker /\ wPc \notin {"done", "crashed"} THEN "crashed" ELSE wPc
          /\ IF stopSawAlive THEN
               \* commands.mjs:485-492 alive was true before stopOwnedTree -> recheck alive / refreshOwner next
               /\ stopPc' = IF cleanupStopped THEN "posix_after_kill" ELSE "posix_recheck_alive"
               /\ stopCleanupStopped' = cleanupStopped
               /\ UNCHANGED <<ownerLocalStopped, ownerProcState,
                              stopHasResult, stopMetaTermSet, stopMetaLocalStopped, stopMetaProcState,
                              stopMetaLaunchStarted, stopSawAlive, stopUnrecDesc, stopWorkerStopErr,
                              stopUsePosixRoot, stopRootHasScope,
                              stopFalseConfirmed, stopOverwroteLiveWorkerOwner, stopDroppedLiveScope>>
             ELSE
               \* Worker was already dead (!alive): persist owner.json immediately (commands.mjs:493-506)
               LET overwriteProcs == cleanupStopped \/ (~stopUsePosixRoot) \/ (stopMetaProcState # "scoped")
                   nextProcState == IF overwriteProcs
                                    THEN (IF stopRootHasScope THEN "scoped" ELSE "unscoped")
                                    ELSE ownerProcState
               IN /\ ownerLocalStopped' = cleanupStopped
                  /\ ownerProcState' = nextProcState
                  /\ stopOverwroteLiveWorkerOwner' = (stopOverwroteLiveWorkerOwner \/ newWorkerAlive)
                  /\ stopFalseConfirmed' = (stopFalseConfirmed \/ (cleanupStopped /\ (newWorkerAlive \/ newTreeAlive)))
                  /\ stopDroppedLiveScope' = (stopDroppedLiveScope
                       \/ (ownerProcState = "scoped" /\ nextProcState # "scoped" /\ (newTreeAlive \/ ~cleanupStopped)))
                  /\ ClearStop
  /\ UNCHANGED <<
       workerHasScope, backendTurn, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerTerminalSet, ownerExpired, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       staleTerminalOwnerRead, missedPublishedFinalOnAllowExp, stopAbortedExpired, stopWinTreeWhileWorkerAlive>>

\* commands.mjs:485-506 POSIX post-kill workerAlive recheck, refreshOwner, optional processes[0].scope fallback & persist
StopPosixFinalize(fallbackKilledTree) ==
  /\ stopPc \in {"posix_recheck_alive", "posix_after_kill"}
  /\ fallbackKilledTree \in {FALSE, TRUE}
  /\ LET nowAlive == IF stopPc = "posix_after_kill" THEN FALSE ELSE e1WorkerAlive
         doFallback == (~nowAlive) /\ (~stopCleanupStopped) /\ stopUsePosixRoot
                       /\ (~stopRootHasScope) /\ (ownerProcState = "scoped")
     IN /\ (fallbackKilledTree => doFallback /\ e1TreeAlive)
        /\ IF nowAlive THEN
             \* Worker stays alive (e.g. unowned): persistOwner stays FALSE, never overwrites owner.json
             /\ ClearStop
             /\ UNCHANGED <<e1TreeAlive, ownerLocalStopped, ownerProcState,
                            stopFalseConfirmed, stopOverwroteLiveWorkerOwner, stopDroppedLiveScope>>
           ELSE IF doFallback THEN
             \* commands.mjs:494-497 scopeless worker dead + refreshed processes[0] has posix-group scope
             LET newTreeAlive == IF fallbackKilledTree THEN FALSE ELSE e1TreeAlive
                 finalStopped == ~newTreeAlive
             IN /\ e1TreeAlive' = newTreeAlive
                /\ ownerLocalStopped' = finalStopped
                /\ ownerProcState' = "scoped"
                /\ stopOverwroteLiveWorkerOwner' = (stopOverwroteLiveWorkerOwner \/ e1WorkerAlive)
                /\ stopFalseConfirmed' = (stopFalseConfirmed \/ (finalStopped /\ (e1WorkerAlive \/ newTreeAlive)))
                /\ UNCHANGED stopDroppedLiveScope
                /\ ClearStop
           ELSE
             \* commands.mjs:498-506 update processes only when stopped, !usePosixWorkerRoot, or !processes[0].scope
             LET finalStopped == stopCleanupStopped
                 overwriteProcs == finalStopped \/ (~stopUsePosixRoot) \/ (ownerProcState # "scoped")
                 nextProcState == IF overwriteProcs
                                  THEN (IF stopRootHasScope THEN "scoped" ELSE "unscoped")
                                  ELSE ownerProcState
             IN /\ ownerLocalStopped' = finalStopped
                /\ ownerProcState' = nextProcState
                /\ stopOverwroteLiveWorkerOwner' = (stopOverwroteLiveWorkerOwner \/ e1WorkerAlive)
                /\ stopFalseConfirmed' = (stopFalseConfirmed \/ (finalStopped /\ (e1WorkerAlive \/ e1TreeAlive)))
                /\ stopDroppedLiveScope' = (stopDroppedLiveScope
                     \/ (ownerProcState = "scoped" /\ nextProcState # "scoped" /\ (e1TreeAlive \/ ~finalStopped)))
                /\ ClearStop
                /\ UNCHANGED e1TreeAlive
  /\ UNCHANGED <<
       e1WorkerAlive, workerHasScope, backendTurn, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerTerminalSet, ownerExpired, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       obsVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr,
       staleTerminalOwnerRead, missedPublishedFinalOnAllowExp, stopAbortedExpired, stopWinTreeWhileWorkerAlive>>

\* commands.mjs:102-125 run --resume: requires final.json, confirmedTreeStopped(owner.json), sessionId
ParentResumeToE2 ==
  /\ ~e2Started
  /\ finalState # "none"
  /\ ownerLocalStopped /\ ~e1WorkerAlive /\ (ownerProcState = "empty" \/ ~e1TreeAlive)
  /\ bindingSession
  /\ e2Started' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, workerHasScope, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, ownerTerminalSet, ownerExpired, ownerProcState, ownerLaunchStarted,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, crashesLeft,
       obsVars, stopVars,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr, ghostOwnerVars>>

Next ==
  \/ WorkerMarkLaunchStarted
  \/ WorkerSpawnChild
  \/ \E ps \in {"scoped", "unscoped", "empty"} : WorkerRecordChild(ps)
  \/ WorkerObserveTreeRecordScope
  \/ \E t \in Turns, o \in {"incomplete", "complete"} : BackendProduceTurnOutcome(t, o)
  \/ WorkerSaveDraft
  \/ WorkerSaveAnswer
  \/ StartTurn2UnboundDelivery
  \/ StartTurn2BindingFrame
  \/ InvalidateStep1ClearBinding
  \/ InvalidateStep2Unlink
  \/ InvalidateStep3RebindTurn2
  \/ WorkerBindTurn2
  \/ WorkerEncounterFault
  \/ ParentRequestStopAbstract
  \/ WorkerBeginShutdown
  \/ \E ok \in {TRUE, FALSE} : WorkerStopTree(ok)
  \/ WorkerWriteOwner
  \/ WorkerWriteFinal
  \/ WorkerExit
  \/ OwnerTimeExpire
  \/ WorkerCrash
  \/ ObserveRunWorkerLostAbstract
  \/ \E ae \in {FALSE, TRUE} : ObsOpen(ae)
  \/ ObsReadFinal1
  \/ ObsRefresh1
  \/ \E ro \in {FALSE, TRUE} : ObsCheckAlive(ro)
  \/ ObsFixLostTime
  \/ ObsReadFinal2
  \/ ObsRefresh2
  \/ \E r \in Recoverers :
       \/ RecoverQueryBackend(r)
       \/ RecoverWriteBody(r)
       \/ RecoverWriteMeta(r)
       \/ RecoverCrash(r)
  \/ \E ok \in {TRUE, FALSE} : StopCleanupOrphanTreeAbstract(ok)
  \/ StopOpen
  \/ StopInitialObserve
  \/ StopLoopRefresh
  \/ \E pr \in {FALSE, TRUE} : StopPostLoopAlive(pr)
  \/ \E out \in {"killed", "unowned_or_false", "native_err"} : StopWinKillWorker(out)
  \/ \E pr \in {FALSE, TRUE} : StopWinRecheckAlive(pr)
  \/ StopPostDeadRefresh
  \/ StopCleanupGate
  \/ \E kw \in {FALSE, TRUE}, kt \in {FALSE, TRUE}, err \in {FALSE, TRUE} :
       StopCleanupPrimary(kw, kt, err)
  \/ \E fkt \in {FALSE, TRUE} : StopPosixFinalize(fkt)
  \/ ParentResumeToE2

Spec == Init /\ [][Next]_vars

(* ==================== SAFETY INVARIANTS ==================== *)

\* 1. Execution 2 (--resume) never runs concurrently with Execution 1 worker or process tree
NoConcurrentResumedExecution ==
  e2Started => (~e1WorkerAlive /\ ~e1TreeAlive)

\* 2. final.json state="completed" requires complete answer, confirmed local stop, no fault/stop
CompletedRequiresProof ==
  finalState = "completed" =>
    /\ answerFile # 0
    /\ finalLocalStopped
    /\ ~faultOccurred
    /\ ~stopRequested

\* 3. Post-answer faults, workerLost, stop, or recover never erase live answer.md of current turn
PostAnswerFaultPreservesAnswer ==
  everLiveAnswerCurr => answerFile = backendTurn

\* 4. Answer selection for current turn is monotonic (never downgrades complete -> draft/missing)
AnswerSelectionMonotonicity ==
  everCompleteCurr => EffectiveAnswerKind = "complete"

\* 5. Interrupted recovery (recovered.md without recovery.json) is never visible; once recovery.json
\*    is published, recovered.md exists and matches the committed turn
RecoveryPublicationConsistency ==
  recMetaPresent => (recBodyPresent /\ recMetaTurn = recBodyTurn)

\* 6. No stale superseded-turn recovery: once Turn 2 has started and Turn 1's answer/draft
\*    was invalidated, read --recover MUST NEVER commit recovery.json for superseded Turn 1
NoStaleSupersededTurnRecovery ==
  (backendTurn = 2 /\ invalidatedForTurn2) =>
    ~(recMetaPresent /\ recMetaTurn = 1)

\* 7. Turn 2 binding is never published on disk while stale Turn 1 answer.md or draft.md still exist
NoTurn2BindingWithStaleTurn1Files ==
  bindingTurn = 2 => (answerFile # 1 /\ draftFile # 1)

\* 8. Two-step owner.json -> final.json observation never returns stale/expired terminal owner metadata
\*    and allowExpired post-exit readFinal never skips an already-published final.json
TerminalOwnerObservationConsistency ==
  /\ ~staleTerminalOwnerRead
  /\ ~missedPublishedFinalOnAllowExp
  /\ (finalState # "none" => ownerTerminalSet)

\* 9. stopRun with allowExpired never aborts with runExpired leaving live processes unstopped,
\*    never reports local_stopped=true while worker or child tree is still alive,
\*    never overwrites owner.json while worker is alive, and never downgrades authoritative scope
\*    while child tree remains live or unconfirmed
StopExpiredCleanupSafety ==
  /\ ~stopAbortedExpired
  /\ ~stopFalseConfirmed
  /\ ~stopOverwroteLiveWorkerOwner
  /\ ~stopDroppedLiveScope
  /\ ~stopWinTreeWhileWorkerAlive

=============================================================================
