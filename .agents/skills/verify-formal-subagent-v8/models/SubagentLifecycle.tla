-------------------------- MODULE SubagentLifecycle --------------------------
(*
  Faithful formal model of the Agent Subagent Adapter v8 turn-superseding,
  durable answer/draft/binding/recovery persistence, post-answer fault
  preservation, stop confirmation, and run --resume exclusion protocol:
    - plugins/agent-subagent/commands/scripts/worker.mjs
      (saveBinding, invalidateSupersededTurn, saveAnswer, saveDraft,
       acceptEvent [binding/draft/answer/delivery/result], stopOwnedTree,
       result downgrade & final.json publication)
    - plugins/agent-subagent/commands/scripts/runtime/store.mjs
      (readExecutionAnswer, saveRecovery, observeRun workerLost,
       confirmedTreeStopped)
    - plugins/agent-subagent/commands/scripts/runtime/commands.mjs
      (runTask --resume gate, recoverRun, stopRun)
*)

EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  Recoverers,    \* Finite set of symmetric concurrent read --recover callers, e.g. {r1, r2}
  MaxCrashes     \* Max worker SIGKILL crashes (e.g. 1)

Symmetry == Permutations(Recoverers)

Turns == {1, 2}

VARIABLES
  \* ---- Ground truth for Execution 1 (OS & backend) ----
  e1WorkerAlive,       \* BOOLEAN
  e1TreeAlive,         \* BOOLEAN: adapter/backend child process tree alive
  backendTurn,         \* 1 | 2: latest turn started in the backend
  backendAnswer,       \* [Turns -> {"none", "incomplete", "complete"}]
  faultOccurred,       \* BOOLEAN: post-answer fault / nonzero adapter exit / scratchCleanupFailed
  stopRequested,       \* BOOLEAN: stop.json or deadline requested
  workerStoppedTree,   \* BOOLEAN: worker's stopOwnedTree result

  \* ---- Execution 1 disk files ----
  ownerLocalStopped,   \* BOOLEAN: owner.json.localTreeStopped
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
  wPc,                 \* "turn1" | "inv_clear_binding" | "inv_unlink" | "inv_rebind2"
                       \* | "turn2" | "closing" | "stopping_tree" | "write_final"
                       \* | "done" | "crashed"
  invMode,             \* "none" | "clear" (delivery unbound) | "rebind2" (binding(turnId=2))
  recPc,               \* [Recoverers -> {"idle", "queried", "wrote_body", "done"}]
  recTargetTurn,       \* [Recoverers -> 0..2]
  e2Started,           \* BOOLEAN: resumed Execution 2 launched
  crashesLeft,         \* 0..MaxCrashes

  \* ---- Ghost observers ----
  invalidatedForTurn2, \* BOOLEAN: Turn 1 answer/draft was unlinked because Turn 2 superseded Turn 1
  everLiveAnswerCurr,  \* BOOLEAN: current backendTurn published live answer.md
  everCompleteCurr     \* BOOLEAN: current backendTurn ever had EffectiveAnswer.kind = "complete"

vars == <<
  e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
  faultOccurred, stopRequested, workerStoppedTree,
  ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
  answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
  finalState, finalAnswerKind, finalLocalStopped, stopFile,
  wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
  invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr
>>

\* store.mjs:480-493 readExecutionAnswer priority: answer.md > (recovered.md + recovery.json) > draft.md > missing
EffectiveAnswerKind ==
  IF answerFile # 0 THEN "complete"
  ELSE IF recBodyPresent /\ recMetaPresent THEN "complete"
  ELSE IF draftFile # 0 THEN "draft"
  ELSE "missing"

EffectiveAnswerSource ==
  IF answerFile # 0 THEN "live"
  ELSE IF recBodyPresent /\ recMetaPresent THEN "recovered"
  ELSE IF draftFile # 0 THEN "live"
  ELSE "none"

Init ==
  /\ e1WorkerAlive = TRUE
  /\ e1TreeAlive = TRUE
  /\ backendTurn = 1
  /\ backendAnswer = [t \in Turns |-> "none"]
  /\ faultOccurred = FALSE
  /\ stopRequested = FALSE
  /\ workerStoppedTree = FALSE
  /\ ownerLocalStopped = FALSE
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
  /\ wPc = "turn1"
  /\ invMode = "none"
  /\ recPc = [r \in Recoverers |-> "idle"]
  /\ recTargetTurn = [r \in Recoverers |-> 0]
  /\ e2Started = FALSE
  /\ crashesLeft = MaxCrashes
  /\ invalidatedForTurn2 = FALSE
  /\ everLiveAnswerCurr = FALSE
  /\ everCompleteCurr = FALSE

(* ==================== 1. BACKEND & WORKER NORMAL TURN EXECUTION ==================== *)

\* Backend produces draft or complete text for the active turn
BackendProduceTurnOutcome(t, outcome) ==
  /\ e1TreeAlive
  /\ t = backendTurn
  /\ outcome \in {"incomplete", "complete"}
  /\ backendAnswer[t] # "complete"
  /\ backendAnswer' = [backendAnswer EXCEPT ![t] = outcome]
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* worker.mjs:277-286 saveDraft: writes draft.md without touching answer.md
WorkerSaveDraft ==
  /\ e1WorkerAlive /\ wPc \in {"turn1", "turn2"}
  /\ LET t == IF wPc = "turn1" THEN 1 ELSE 2
     IN /\ backendAnswer[t] \in {"incomplete", "complete"}
        /\ draftFile # t
        /\ draftFile' = t
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* worker.mjs:259-276 saveAnswer: atomically publishes answer.md for current turn
WorkerSaveAnswer ==
  /\ e1WorkerAlive /\ wPc \in {"turn1", "turn2"}
  /\ LET t == IF wPc = "turn1" THEN 1 ELSE 2
     IN /\ backendAnswer[t] = "complete"
        /\ answerFile # t
        /\ answerFile' = t
        /\ everLiveAnswerCurr' = (everLiveAnswerCurr \/ (t = backendTurn))
        /\ everCompleteCurr' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2>>

(* ==================== 2. TURN 1 -> TURN 2 SUPERSEDING (worker.mjs:201-224, 289-349) ==================== *)

\* Path A (worker.mjs:341-349): unbound delivery(submitted) after Turn 1 had complete answer
\* calls invalidateSupersededTurn({ clearTurnId: true })
StartTurn2UnboundDelivery ==
  /\ e1WorkerAlive /\ e1TreeAlive /\ wPc = "turn1"
  /\ answerFile = 1
  /\ backendTurn' = 2
  /\ wPc' = "inv_clear_binding"
  /\ invMode' = "clear"
  /\ everLiveAnswerCurr' = FALSE
  /\ everCompleteCurr' = FALSE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft, invalidatedForTurn2>>

\* Path B (worker.mjs:289-301): binding({ turnId: 2 }) when binding.turnId = 1
\* calls invalidateSupersededTurn({ clearTurnId: true, clearTurnBaseline: true }), then saveBinding({ turnId: 2 })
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
       e1WorkerAlive, e1TreeAlive, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft, invalidatedForTurn2>>

\* worker.mjs:205-213 invalidateSupersededTurn Step 1: clear superseded turnId in binding.json BEFORE unlinking
InvalidateStep1ClearBinding ==
  /\ e1WorkerAlive /\ wPc = "inv_clear_binding"
  /\ bindingTurn' = 0
  /\ wPc' = "inv_unlink"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* worker.mjs:214-217 invalidateSupersededTurn Step 2: unlink answer.md (and draft.md) AFTER binding.json cleared
InvalidateStep2Unlink ==
  /\ e1WorkerAlive /\ wPc = "inv_unlink"
  /\ answerFile' = 0
  /\ draftFile' = 0
  /\ invalidatedForTurn2' = TRUE
  /\ wPc' = IF invMode = "clear" THEN "turn2" ELSE "inv_rebind2"
  /\ invMode' = IF invMode = "clear" THEN "none" ELSE invMode
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft,
       everLiveAnswerCurr, everCompleteCurr>>

\* worker.mjs:301 saveBinding({ turnId: 2 }) Step 3: publish Turn 2 binding AFTER old files unlinked
InvalidateStep3RebindTurn2 ==
  /\ e1WorkerAlive /\ wPc = "inv_rebind2"
  /\ bindingTurn' = 2
  /\ wPc' = "turn2"
  /\ invMode' = "none"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* Late binding(turnId=2) arriving in turn2 after unbound delivery cleared bindingTurn
WorkerBindTurn2 ==
  /\ e1WorkerAlive /\ wPc = "turn2" /\ bindingTurn = 0
  /\ bindingTurn' = 2
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

(* ==================== 3. FAULTS, STOP, CLEAN SHUTDOWN & WORKER CRASH ==================== *)

\* Post-answer or runtime fault (stderr > 8MiB, nonzero adapter exit, scratchCleanupFailed, etc.)
WorkerEncounterFault ==
  /\ e1WorkerAlive /\ wPc \in {"turn1", "turn2", "closing"}
  /\ ~faultOccurred
  /\ faultOccurred' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* commands.mjs:418 parent writes stop.json
ParentRequestStop ==
  /\ ~stopFile /\ finalState = "none"
  /\ stopFile' = TRUE
  /\ stopRequested' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

WorkerBeginShutdown ==
  /\ e1WorkerAlive /\ wPc \in {"turn1", "turn2"}
  /\ wPc' = "stopping_tree"
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* worker.mjs:513-518 stopOwnedTree: either confirms full tree stopped or fails unconfirmed
WorkerStopTree(succeeded) ==
  /\ e1WorkerAlive /\ wPc = "stopping_tree"
  /\ succeeded \in {TRUE, FALSE}
  /\ workerStoppedTree' = succeeded
  /\ e1TreeAlive' = IF succeeded THEN FALSE ELSE e1TreeAlive
  /\ wPc' = "write_final"
  /\ UNCHANGED <<
       e1WorkerAlive, backendTurn, backendAnswer, faultOccurred, stopRequested,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* worker.mjs:535-587 downgrade rule, atomic owner.json + final.json, exit
WorkerWriteFinalAndExit ==
  /\ e1WorkerAlive /\ wPc = "write_final"
  /\ LET canComplete == (~faultOccurred) /\ workerStoppedTree /\ (~stopRequested) /\ (answerFile # 0)
         st == IF canComplete THEN "completed"
               ELSE IF stopRequested /\ workerStoppedTree /\ ~faultOccurred THEN "cancelled"
               ELSE "unknown"
         ak == IF answerFile # 0 THEN "complete" ELSE IF draftFile # 0 THEN "draft" ELSE "missing"
     IN /\ ownerLocalStopped' = workerStoppedTree
        /\ finalState' = st
        /\ finalAnswerKind' = ak
        /\ finalLocalStopped' = workerStoppedTree
        /\ e1WorkerAlive' = FALSE
        /\ wPc' = "done"
  /\ UNCHANGED <<
       e1TreeAlive, backendTurn, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       stopFile, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* Worker SIGKILL at any live point (backend tree may stay alive as orphan!)
WorkerCrash ==
  /\ e1WorkerAlive /\ crashesLeft > 0
  /\ wPc \notin {"done", "crashed"}
  /\ e1WorkerAlive' = FALSE
  /\ wPc' = "crashed"
  /\ crashesLeft' = crashesLeft - 1
  /\ UNCHANGED <<
       e1TreeAlive, backendTurn, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       invMode, recPc, recTargetTurn, e2Started,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* store.mjs:571-597 observeRun(readOnly=false): workerLost writes final.json preserving answer.md/draft.md
ObserveRunWorkerLost ==
  /\ ~e1WorkerAlive /\ finalState = "none"
  /\ LET ak == IF answerFile # 0 THEN "complete" ELSE IF draftFile # 0 THEN "draft" ELSE "missing"
     IN /\ finalState' = "unknown"
        /\ finalAnswerKind' = ak
        /\ finalLocalStopped' = ownerLocalStopped
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       stopFile, wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

(* ==================== 4. READ --RECOVER (commands.mjs:293-339, store.mjs:495-522) ==================== *)

\* Step 1: recoverRun checks no complete answer, !workerAlive, bindingRecoverable, sessionId,
\* and adapter queries backend for exact bindingTurn (returns recovered only when complete)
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
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* Step 2 (store.mjs:502-518): saveRecovery re-checks gates and writes recovered.md first
RecoverWriteBody(r) ==
  /\ recPc[r] = "queried"
  /\ EffectiveAnswerKind # "complete"
  /\ ~e1WorkerAlive
  /\ (bindingTurn = 0 \/ recTargetTurn[r] = bindingTurn)
  /\ recBodyPresent' = TRUE
  /\ recBodyTurn' = recTargetTurn[r]
  /\ recPc' = [recPc EXCEPT ![r] = "wrote_body"]
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* Step 3 (store.mjs:519): saveRecovery publishes recovery.json last
RecoverWriteMeta(r) ==
  /\ recPc[r] = "wrote_body"
  /\ recMetaPresent' = TRUE
  /\ recMetaTurn' = recTargetTurn[r]
  /\ recPc' = [recPc EXCEPT ![r] = "done"]
  /\ everCompleteCurr' = (everCompleteCurr \/ (recTargetTurn[r] = backendTurn))
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr>>

\* Crash of read --recover caller between writing recovered.md and recovery.json
RecoverCrash(r) ==
  /\ recPc[r] \in {"queried", "wrote_body"}
  /\ recPc' = [recPc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

(* ==================== 5. STOP CLEANUP & RUN --RESUME (commands.mjs:102-125, 442-450) ==================== *)

\* commands.mjs:442-450 stopRun cleans orphaned tree after !workerAlive and persists owner.json
StopCleanupOrphanTree(succeeded) ==
  /\ ~e1WorkerAlive
  /\ ~(ownerLocalStopped /\ ~e1TreeAlive)
  /\ succeeded \in {TRUE, FALSE}
  /\ e1TreeAlive' = IF succeeded THEN FALSE ELSE e1TreeAlive
  /\ ownerLocalStopped' = succeeded
  /\ UNCHANGED <<
       e1WorkerAlive, backendTurn, backendAnswer, faultOccurred, stopRequested, workerStoppedTree,
       bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, e2Started, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

\* commands.mjs:102-125 run --resume: requires final.json, confirmedTreeStopped, sessionId
ParentResumeToE2 ==
  /\ ~e2Started
  /\ finalState # "none"
  /\ ownerLocalStopped /\ ~e1WorkerAlive /\ ~e1TreeAlive
  /\ bindingSession
  /\ e2Started' = TRUE
  /\ UNCHANGED <<
       e1WorkerAlive, e1TreeAlive, backendTurn, backendAnswer,
       faultOccurred, stopRequested, workerStoppedTree,
       ownerLocalStopped, bindingSession, bindingTurn, bindingRecoverable,
       answerFile, draftFile, recBodyPresent, recBodyTurn, recMetaPresent, recMetaTurn,
       finalState, finalAnswerKind, finalLocalStopped, stopFile,
       wPc, invMode, recPc, recTargetTurn, crashesLeft,
       invalidatedForTurn2, everLiveAnswerCurr, everCompleteCurr>>

Next ==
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
  \/ ParentRequestStop
  \/ WorkerBeginShutdown
  \/ \E ok \in {TRUE, FALSE} : WorkerStopTree(ok)
  \/ WorkerWriteFinalAndExit
  \/ WorkerCrash
  \/ ObserveRunWorkerLost
  \/ \E r \in Recoverers :
       \/ RecoverQueryBackend(r)
       \/ RecoverWriteBody(r)
       \/ RecoverWriteMeta(r)
       \/ RecoverCrash(r)
  \/ \E ok \in {TRUE, FALSE} : StopCleanupOrphanTree(ok)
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

=============================================================================
