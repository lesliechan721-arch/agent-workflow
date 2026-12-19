---------------------------- MODULE SubagentComm ----------------------------
(*
  Faithful formal model of the Agent Subagent Adapter v8 bidirectional
  communication, outbox/gap accounting, awaitingParent wakeup, drain,
  and workerLost crash-recovery protocol:
    - plugins/agent-subagent/commands/scripts/worker.mjs
      (state, event, maybeDrain, settleOutbox, flushOutbox, submitInput,
       confirmPendingTurnBoundaryDelivery, acceptEvent, shutdown cleanup)
    - plugins/agent-subagent/commands/scripts/runtime/adapter-channel.mjs
      (createChildChannel: updateAwaitingParent, schedule, receive, close,
       handleRequest, acceptInput)
    - plugins/agent-subagent/commands/scripts/runtime/commands.mjs
      (sendInput, awaitingParentSnapshot, reportAwaitingParent, eventReport)
    - plugins/agent-subagent/commands/scripts/runtime/store.mjs
      (observeRun workerLost outbox->gap conversion, saveGap)
    - plugins/agent-subagent/commands/scripts/runtime/protocol.mjs
      (createProtocolState: drain & message discipline)
*)

EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  Msgs,          \* Finite set of distinct parent message IDs, e.g. {1, 2}
  PassiveMode,   \* "none" | "in-turn" | "turn-boundary"
  MaxChildMsgs,  \* Max child send_parent messages in a trace (e.g. 1)
  MaxCrashes     \* Max worker SIGKILL crashes in a trace (e.g. 1)

Max(a, b) == IF a >= b THEN a ELSE b

VARIABLES
  \* ---- Disk state (observed across processes) ----
  snapState,         \* "running" | "closing" | "terminal"
  snapAwaiting,      \* BOOLEAN: snapshot.json.awaitingParent
  snapLastDelivSeq,  \* Nat: snapshot.json.lastDeliveredSeq
  eventSeq,          \* Nat: highest sequence number written in events/
  outboxPhase,       \* [Msgs -> {"none", "queued", "writing"}]
  outboxAck,         \* [Msgs -> Nat]
  gapStatus,         \* [Msgs -> {"none", "notSubmitted", "unknown"}]
  finalExists,       \* BOOLEAN: final.json present on disk
  stopFile,          \* BOOLEAN: stop.json present on disk

  \* ---- Parent CLI command state ----
  sendPc,            \* [Msgs -> {"idle", "checked", "done"}]
  sendReply,         \* [Msgs -> {"none", "queued", "unknown"}]
  waitPc,            \* "idle" | "read_snap1" | "checked_outbox" | "reread_snap"
  waitStaleCand,     \* BOOLEAN: WaitRereadSnap read snapLastDelivSeq < outboxAck[m] for an already-accepted & unlinked m
  staleWakeup,       \* Ghost: awaitingParentSnapshot woke after WaitRereadSnap observed stale lastDeliveredSeq
  wokeAfterFinal,    \* Ghost: awaitingParentSnapshot woke with state="running" awaiting_parent=true while final.json existed

  \* ---- Worker, Bridge & Adapter in-memory state ----
  workerAlive,       \* BOOLEAN
  workerPhase,       \* "running" | "closing" | "cleanup" | "done" | "crashed"
  stopReason,        \* BOOLEAN
  closingStarted,    \* BOOLEAN
  draining,          \* BOOLEAN
  adapterIdle,       \* BOOLEAN
  bridgeClosed,      \* BOOLEAN
  receiving,         \* BOOLEAN: child currently blocked in receive_parent
  receiveLock,       \* BOOLEAN: adapter-channel receiveFinished barrier
  receiveMsg,        \* 0 \cup Msgs: message currently completing explicit receive settle
  bridgeStatus,      \* [Msgs -> {"none", "in_queue", "delivering_recv", "in_adapter", "settled"}]
  settlePc,          \* [Msgs -> {"none", "sub_snap", "sub_unlink", "sub_recheck",
                     \*           "gap_write", "gap_unlink", "gap_event"}]
  settleOutcome,     \* [Msgs -> {"none", "submitted", "notSubmitted", "unknown"}]
  confirmedByChild,  \* [Msgs -> BOOLEAN]: turn-boundary child tool call confirmed pending input
  childMsgsSent,     \* 0..MaxChildMsgs
  crashesLeft,       \* 0..MaxCrashes

  \* ---- Ghost observers for safety invariants ----
  everWrittenOutbox, \* [Msgs -> BOOLEAN]: message reached disk outbox/
  backendAccepted,   \* [Msgs -> BOOLEAN]: child received or adapter confirmed submitted
  uncertainInFlight, \* [Msgs -> BOOLEAN]: submitted to adapter/child without notSubmitted proof
  submitCount,       \* [Msgs -> Nat]: how many times m was delivered to child or adapter
  drainCount,        \* Nat: number of drain frames sent
  msgSentAfterDrain  \* BOOLEAN: ghost violation detector for protocol.mjs:106

vars == <<
  snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
  outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
  sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
  workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
  bridgeClosed, receiving, receiveLock, receiveMsg,
  bridgeStatus, settlePc, settleOutcome, confirmedByChild,
  childMsgsSent, crashesLeft,
  everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
  drainCount, msgSentAfterDrain
>>

HasQueuedBridgeInput == \E m \in Msgs : bridgeStatus[m] = "in_queue"
HasInAdapter == \E m \in Msgs : bridgeStatus[m] = "in_adapter"
HasActiveSettle == \E m \in Msgs : settlePc[m] # "none"
OutboxEmptyOnDisk == \A m \in Msgs : outboxPhase[m] = "none"

\* Bridge predicate adapter-channel.mjs:31
BridgeAwaitingParent == (~bridgeClosed) /\ receiving /\ (~HasQueuedBridgeInput)

\* worker.mjs:58 adapterClosing()
AdapterClosing == closingStarted \/ workerPhase \in {"closing", "cleanup", "done"}

\* worker.mjs:415-420 canSubmitInput()
CanPassiveSubmit ==
  /\ ~draining /\ ~AdapterClosing /\ ~stopReason
  /\ (PassiveMode = "in-turn" \/ (PassiveMode = "turn-boundary" /\ adapterIdle))

\* Effective delivery gap view synthesized by commands.mjs:189-205 eventReport(includeGaps=true)
EffectiveGapStatus(m) ==
  IF gapStatus[m] # "none" THEN gapStatus[m]
  ELSE IF outboxPhase[m] = "queued" THEN "notSubmitted"
  ELSE IF outboxPhase[m] = "writing" THEN "unknown"
  ELSE "none"

Init ==
  /\ snapState = "running"
  /\ snapAwaiting = FALSE
  /\ snapLastDelivSeq = 0
  /\ eventSeq = 0
  /\ outboxPhase = [m \in Msgs |-> "none"]
  /\ outboxAck = [m \in Msgs |-> 0]
  /\ gapStatus = [m \in Msgs |-> "none"]
  /\ finalExists = FALSE
  /\ stopFile = FALSE
  /\ sendPc = [m \in Msgs |-> "idle"]
  /\ sendReply = [m \in Msgs |-> "none"]
  /\ waitPc = "idle"
  /\ waitStaleCand = FALSE
  /\ staleWakeup = FALSE
  /\ wokeAfterFinal = FALSE
  /\ workerAlive = TRUE
  /\ workerPhase = "running"
  /\ stopReason = FALSE
  /\ closingStarted = FALSE
  /\ draining = FALSE
  /\ adapterIdle = FALSE
  /\ bridgeClosed = FALSE
  /\ receiving = FALSE
  /\ receiveLock = FALSE
  /\ receiveMsg = 0
  /\ bridgeStatus = [m \in Msgs |-> "none"]
  /\ settlePc = [m \in Msgs |-> "none"]
  /\ settleOutcome = [m \in Msgs |-> "none"]
  /\ confirmedByChild = [m \in Msgs |-> FALSE]
  /\ childMsgsSent = 0
  /\ crashesLeft = MaxCrashes
  /\ everWrittenOutbox = [m \in Msgs |-> FALSE]
  /\ backendAccepted = [m \in Msgs |-> FALSE]
  /\ uncertainInFlight = [m \in Msgs |-> FALSE]
  /\ submitCount = [m \in Msgs |-> 0]
  /\ drainCount = 0
  /\ msgSentAfterDrain = FALSE

(* ==================== 1. PARENT SEND (commands.mjs:379-397) ==================== *)

\* Step 1: observeRun sees non-terminal running state (fails runEnded if worker dead or final exists)
SendCheckRunning(m) ==
  /\ sendPc[m] = "idle"
  /\ ~finalExists /\ workerAlive /\ snapState = "running"
  \* Break permutation symmetry on message IDs without losing concurrent send interleavings:
  \* lower-numbered message checks first (both can still be concurrently in "checked").
  /\ \A k \in Msgs : k < m => sendPc[k] # "idle"
  /\ sendPc' = [sendPc EXCEPT ![m] = "checked"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 2: latestEventSequence + atomicJson(outbox/<name>, queued) + post-write snapshot check
SendWriteOutbox(m) ==
  /\ sendPc[m] = "checked"
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "queued"]
  /\ outboxAck' = [outboxAck EXCEPT ![m] = eventSeq]
  /\ sendPc' = [sendPc EXCEPT ![m] = "done"]
  /\ sendReply' = [sendReply EXCEPT ![m] = IF snapState = "running" THEN "queued" ELSE "unknown"]
  /\ everWrittenOutbox' = [everWrittenOutbox EXCEPT ![m] = TRUE]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       gapStatus, finalExists, stopFile, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

(* ==================== 2. WORKER FLUSH & BRIDGE DELIVERY ==================== *)

\* worker.mjs:128-148 flushOutbox: persist phase="writing" before bridge.acceptInput (never replayed)
WorkerFlushMarkWriting(m) ==
  /\ workerAlive /\ workerPhase = "running"
  /\ ~stopReason /\ ~draining /\ ~AdapterClosing /\ ~bridgeClosed
  /\ outboxPhase[m] = "queued"
  /\ bridgeStatus[m] = "none"
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "writing"]
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "in_queue"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* adapter-channel.mjs:42-45 schedule(): deliver queued input to waiting receive_parent
BridgeDeliverToReceiver(m) ==
  /\ workerAlive /\ ~bridgeClosed /\ receiving
  /\ bridgeStatus[m] = "in_queue"
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "delivering_recv"]
  /\ receiving' = FALSE
  /\ receiveMsg' = m
  /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = TRUE]
  /\ submitCount' = [submitCount EXCEPT ![m] = @ + 1]
  \* Note: we intentionally leave snapAwaiting unchanged here to stress the worst-case
  \* race where onAwaitingParentChange(false) has not yet landed before settleOutbox.
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiveLock,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted,
       drainCount, msgSentAfterDrain>>

\* adapter-channel.mjs:121-125 handleRequest: publish response to child & settle(submitted)
ReceivePublishSuccess(m) ==
  /\ workerAlive /\ bridgeStatus[m] = "delivering_recv"
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "settled"]
  /\ settleOutcome' = [settleOutcome EXCEPT ![m] = "submitted"]
  /\ settlePc' = [settlePc EXCEPT ![m] = "sub_snap"]
  /\ backendAccepted' = [backendAccepted EXCEPT ![m] = TRUE]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* adapter-channel.mjs:127-128 handleRequest catch: response publish failed -> settle(unknown)
ReceivePublishFailure(m) ==
  /\ workerAlive /\ bridgeStatus[m] = "delivering_recv"
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "settled"]
  /\ settleOutcome' = [settleOutcome EXCEPT ![m] = "unknown"]
  /\ settlePc' = [settlePc EXCEPT ![m] = "gap_write"]
  /\ receiveLock' = FALSE
  /\ receiveMsg' = 0
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* adapter-channel.mjs:47-60 + worker.mjs:150-191: passive delivery via writeFrame(message)
BridgeStartPassiveSubmit(m) ==
  /\ workerAlive /\ ~bridgeClosed /\ ~receiving
  /\ PassiveMode # "none"
  /\ ~HasInAdapter
  /\ CanPassiveSubmit
  /\ bridgeStatus[m] = "in_queue"
  /\ adapterIdle' = FALSE
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "in_adapter"]
  /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = TRUE]
  /\ submitCount' = [submitCount EXCEPT ![m] = @ + 1]
  /\ msgSentAfterDrain' = (msgSentAfterDrain \/ (drainCount > 0))
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted,
       drainCount>>

\* worker.mjs:332-356 acceptEvent('delivery'): legal even during closing before adapter exit
AdapterDelivery(m, st) ==
  /\ workerAlive /\ workerPhase \in {"running", "closing"}
  /\ bridgeStatus[m] = "in_adapter"
  /\ st \in {"submitted", "notSubmitted", "unknown"}
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "settled"]
  /\ IF confirmedByChild[m] THEN
       \* worker.mjs:336 already settled via confirmPendingTurnBoundaryDelivery
       UNCHANGED <<settlePc, settleOutcome, backendAccepted, uncertainInFlight>>
     ELSE IF st = "submitted" THEN
       /\ settleOutcome' = [settleOutcome EXCEPT ![m] = "submitted"]
       /\ settlePc' = [settlePc EXCEPT ![m] = "sub_snap"]
       /\ backendAccepted' = [backendAccepted EXCEPT ![m] = TRUE]
       /\ UNCHANGED uncertainInFlight
     ELSE IF st = "notSubmitted" THEN
       /\ settleOutcome' = [settleOutcome EXCEPT ![m] = "notSubmitted"]
       /\ settlePc' = [settlePc EXCEPT ![m] = "gap_write"]
       \* Adapter proved backend rejected before model input.
       /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = FALSE]
       /\ UNCHANGED backendAccepted
     ELSE
       /\ settleOutcome' = [settleOutcome EXCEPT ![m] = "unknown"]
       /\ settlePc' = [settlePc EXCEPT ![m] = "gap_write"]
       /\ UNCHANGED <<backendAccepted, uncertainInFlight>>
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, submitCount, drainCount, msgSentAfterDrain>>

\* worker.mjs:225-253 confirmPendingTurnBoundaryDelivery (triggered by child send/receive)
ConfirmTurnBoundaryByChild(m) ==
  /\ workerAlive /\ ~bridgeClosed /\ ~AdapterClosing /\ ~stopReason
  /\ PassiveMode = "turn-boundary"
  /\ bridgeStatus[m] = "in_adapter"
  /\ ~confirmedByChild[m]
  /\ confirmedByChild' = [confirmedByChild EXCEPT ![m] = TRUE]
  /\ backendAccepted' = [backendAccepted EXCEPT ![m] = TRUE]
  /\ settleOutcome' = [settleOutcome EXCEPT ![m] = "submitted"]
  /\ settlePc' = [settlePc EXCEPT ![m] = "sub_snap"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, childMsgsSent, crashesLeft,
       everWrittenOutbox, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

(* ==================== 3. SETTLE OUTBOX (worker.mjs:112-127, store.mjs:410-415) ==================== *)

\* Step 1 (submitted): write snapshot.json(awaitingParent=false, lastDeliveredSeq=max(..., ackSeq))
SettleSubWriteSnap(m) ==
  /\ workerAlive /\ settlePc[m] = "sub_snap"
  /\ snapAwaiting' = FALSE
  /\ snapLastDelivSeq' = Max(snapLastDelivSeq, outboxAck[m])
  /\ settlePc' = [settlePc EXCEPT ![m] = "sub_unlink"]
  /\ UNCHANGED <<
       snapState, eventSeq, outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 2 (submitted): unlink outbox/<name>
SettleSubUnlink(m) ==
  /\ workerAlive /\ settlePc[m] = "sub_unlink"
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "none"]
  /\ settlePc' = [settlePc EXCEPT ![m] = "sub_recheck"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 3 (submitted): worker.mjs:121 recheck bridge.isAwaitingParent() & release receiveFinished
SettleSubRecheck(m) ==
  /\ workerAlive /\ settlePc[m] = "sub_recheck"
  /\ snapAwaiting' = IF ~AdapterClosing /\ ~stopReason /\ BridgeAwaitingParent
                     THEN TRUE ELSE snapAwaiting
  /\ settlePc' = [settlePc EXCEPT ![m] = "none"]
  /\ IF receiveMsg = m THEN
       /\ receiveLock' = FALSE
       /\ receiveMsg' = 0
     ELSE
       UNCHANGED <<receiveLock, receiveMsg>>
  /\ UNCHANGED <<
       snapState, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 1 (gap): store.mjs:412 atomicJson(gaps/<name>)
SettleGapWrite(m) ==
  /\ workerAlive /\ settlePc[m] = "gap_write"
  /\ gapStatus' = [gapStatus EXCEPT ![m] = settleOutcome[m]]
  /\ settlePc' = [settlePc EXCEPT ![m] = "gap_unlink"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 2 (gap): store.mjs:413 unlink(outbox/<name>)
SettleGapUnlink(m) ==
  /\ workerAlive /\ settlePc[m] = "gap_unlink"
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "none"]
  /\ settlePc' = [settlePc EXCEPT ![m] = "gap_event"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 3 (gap): worker.mjs:124 event({ type: 'delivery', gap })
SettleGapEvent(m) ==
  /\ workerAlive /\ settlePc[m] = "gap_event"
  /\ eventSeq' = eventSeq + 1
  /\ settlePc' = [settlePc EXCEPT ![m] = "none"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

(* ==================== 4. CHILD TOOLS & IDLE / DRAIN ==================== *)

\* worker.mjs:399-405 + adapter-channel.mjs:104-110 child send_parent
ChildSendParent ==
  /\ workerAlive /\ ~bridgeClosed /\ ~draining /\ ~AdapterClosing /\ ~stopReason
  /\ ~receiveLock
  /\ childMsgsSent < MaxChildMsgs
  \* In turn-boundary mode, confirmPendingTurnBoundaryDelivery completes first (worker.mjs:403)
  /\ \A m \in Msgs : ~(PassiveMode = "turn-boundary" /\ bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m])
  /\ eventSeq' = eventSeq + 1
  /\ childMsgsSent' = childMsgsSent + 1
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       crashesLeft, everWrittenOutbox, backendAccepted, uncertainInFlight,
       submitCount, drainCount, msgSentAfterDrain>>

\* adapter-channel.mjs:62-80, 102, 111-119 child receive_parent (no queued input -> blocks)
ChildReceiveWait ==
  /\ workerAlive /\ ~bridgeClosed /\ ~receiving /\ ~receiveLock
  /\ ~HasQueuedBridgeInput
  \* In turn-boundary mode, onAwaitingParentChange(true) awaits confirmPendingTurnBoundaryDelivery first
  /\ \A m \in Msgs : ~(PassiveMode = "turn-boundary" /\ bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m])
  /\ receiving' = TRUE
  /\ receiveLock' = TRUE
  /\ snapAwaiting' = IF ~AdapterClosing /\ ~stopReason THEN TRUE ELSE snapAwaiting
  /\ UNCHANGED <<
       snapState, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* adapter-channel.mjs:42-45 + 78 child receive_parent finds queued input immediately
ChildReceiveImmediate(m) ==
  /\ workerAlive /\ ~bridgeClosed /\ ~receiving /\ ~receiveLock
  /\ bridgeStatus[m] = "in_queue"
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "delivering_recv"]
  /\ receiveLock' = TRUE
  /\ receiveMsg' = m
  /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = TRUE]
  /\ submitCount' = [submitCount EXCEPT ![m] = @ + 1]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted,
       drainCount, msgSentAfterDrain>>

\* adapter-channel.mjs:74-77 receive_parent timeout
ChildReceiveTimeout ==
  /\ workerAlive /\ receiving
  /\ receiving' = FALSE
  /\ receiveLock' = FALSE
  /\ snapAwaiting' = FALSE
  /\ UNCHANGED <<
       snapState, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* worker.mjs:357-363 acceptEvent('idle') after flushOutbox sees no pending delivery or queued outbox
AdapterIdle ==
  /\ workerAlive /\ workerPhase = "running"
  /\ PassiveMode # "none"
  /\ ~stopReason /\ ~draining /\ ~AdapterClosing
  /\ ~HasInAdapter
  /\ \A m \in Msgs : outboxPhase[m] # "queued"
  /\ ~adapterIdle
  /\ adapterIdle' = TRUE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* worker.mjs:103-111 maybeDrain: closes bridge and emits drain frame at most once
WorkerMaybeDrain ==
  /\ workerAlive /\ workerPhase = "running"
  /\ adapterIdle /\ ~draining /\ ~stopReason /\ ~AdapterClosing
  /\ ~HasInAdapter /\ ~HasQueuedBridgeInput
  /\ \A m \in Msgs : bridgeStatus[m] # "delivering_recv"
  /\ draining' = TRUE
  /\ adapterIdle' = FALSE
  /\ bridgeClosed' = TRUE
  /\ receiving' = FALSE
  /\ receiveLock' = FALSE
  /\ snapAwaiting' = FALSE
  /\ drainCount' = drainCount + 1
  /\ UNCHANGED <<
       snapState, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       msgSentAfterDrain>>

(* ==================== 5. CLOSING, STOP, CLEANUP & CRASH ==================== *)

\* Parent stop (commands.mjs:418) or adapter closing (worker.mjs:364-369, 465-473)
\* Closes bridge: unattempted in_queue entries immediately settle as notSubmitted (adapter-channel.mjs:88);
\* in_adapter entries remain open for late delivery frame (worker.mjs:159-162).
WorkerBeginClosing ==
  /\ workerAlive /\ workerPhase = "running"
  /\ workerPhase' = "closing"
  /\ closingStarted' = TRUE
  /\ adapterIdle' = FALSE
  /\ bridgeClosed' = TRUE
  /\ receiving' = FALSE
  /\ snapState' = "closing"
  /\ snapAwaiting' = FALSE
  /\ bridgeStatus' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "settled" ELSE bridgeStatus[m]]
  /\ settleOutcome' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "notSubmitted" ELSE settleOutcome[m]]
  /\ settlePc' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "gap_write" ELSE settlePc[m]]
  /\ UNCHANGED <<
       snapLastDelivSeq, eventSeq, outboxPhase, outboxAck, gapStatus, finalExists,
       stopFile, sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, stopReason, draining, receiveLock, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* worker.mjs:507-511 post-loop: remaining unresolved adapter deliveries become unknown;
\* any delivering_recv interrupted by close timeout becomes unknown (adapter-channel.mjs:91).
WorkerResolveUnsettledOnExit ==
  /\ workerAlive /\ workerPhase = "closing"
  /\ \E m \in Msgs : bridgeStatus[m] \in {"in_adapter", "delivering_recv"}
  /\ bridgeStatus' = [m \in Msgs |->
       IF bridgeStatus[m] \in {"in_adapter", "delivering_recv"} THEN "settled"
       ELSE bridgeStatus[m]]
  /\ settleOutcome' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m] THEN "unknown"
       ELSE IF bridgeStatus[m] = "delivering_recv" THEN "unknown"
       ELSE settleOutcome[m]]
  /\ settlePc' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m] THEN "gap_write"
       ELSE IF bridgeStatus[m] = "delivering_recv" THEN "gap_write"
       ELSE settlePc[m]]
  /\ receiveLock' = FALSE
  /\ receiveMsg' = 0
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* worker.mjs:546-556 final outbox sweep once all outboxSettles finished
WorkerFinalOutboxSweep ==
  /\ workerAlive /\ workerPhase = "closing"
  /\ ~HasInAdapter /\ ~HasActiveSettle
  /\ \A m \in Msgs : bridgeStatus[m] \notin {"in_queue", "delivering_recv"}
  /\ workerPhase' = "cleanup"
  /\ gapStatus' = [m \in Msgs |->
       IF outboxPhase[m] = "queued" THEN "notSubmitted"
       ELSE IF outboxPhase[m] = "writing" THEN "unknown"
       ELSE gapStatus[m]]
  /\ outboxPhase' = [m \in Msgs |-> "none"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, finalExists, stopFile, sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* worker.mjs:579-587 publish final.json, update snapshot.json, and exit cleanly
WorkerPublishFinal ==
  /\ workerAlive /\ workerPhase = "cleanup"
  /\ finalExists' = TRUE
  /\ snapState' = "terminal"
  /\ snapAwaiting' = FALSE
  /\ workerPhase' = "done"
  /\ workerAlive' = FALSE
  /\ UNCHANGED <<
       snapLastDelivSeq, eventSeq, outboxPhase, outboxAck, gapStatus, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* SIGKILL of worker at any point before normal exit (disk files frozen as-is)
WorkerCrash ==
  /\ workerAlive /\ crashesLeft > 0
  /\ workerAlive' = FALSE
  /\ workerPhase' = "crashed"
  /\ bridgeClosed' = TRUE
  /\ receiving' = FALSE
  /\ receiveLock' = FALSE
  /\ crashesLeft' = crashesLeft - 1
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       stopReason, closingStarted, draining, adapterIdle, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, everWrittenOutbox, backendAccepted, uncertainInFlight,
       submitCount, drainCount, msgSentAfterDrain>>

\* store.mjs:584-588 observeRun(readOnly=false) Step 1: atomically publish final.json (workerLost) FIRST
ObserveRunWriteFinal ==
  /\ ~workerAlive /\ ~finalExists
  /\ finalExists' = TRUE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* store.mjs:590-597 observeRun(readOnly=false) Step 2: drain remaining outbox/ entries into gaps/ AFTER final.json exists
ObserveRunDrainOutbox(m) ==
  /\ ~workerAlive /\ finalExists
  /\ outboxPhase[m] \in {"queued", "writing"}
  /\ gapStatus' = [gapStatus EXCEPT ![m] =
       IF outboxPhase[m] = "queued" THEN "notSubmitted" ELSE "unknown"]
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "none"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

(* ==================== 6. PARENT WAIT awaitingParentSnapshot (commands.mjs:208-218) ==================== *)

\* Step 1: observeRun sees live worker, no final.json, state="running", awaitingParent=true
\* (store.mjs:571 returns synthetic workerLost final if !workerAlive)
WaitReadSnap1 ==
  /\ waitPc = "idle"
  /\ workerAlive /\ ~finalExists /\ snapState = "running" /\ snapAwaiting
  /\ waitPc' = "read_snap1"
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 2: commands.mjs:210 confirms outbox/ is empty on disk
WaitCheckOutboxEmpty ==
  /\ waitPc = "read_snap1"
  /\ OutboxEmptyOnDisk
  /\ waitPc' = "checked_outbox"
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 3: commands.mjs:215-216 re-reads snapshot.json after outbox check
WaitRereadSnap ==
  /\ waitPc = "checked_outbox"
  /\ IF snapState = "running" /\ snapAwaiting THEN
       /\ waitPc' = "reread_snap"
       /\ waitStaleCand' = (\E m \in Msgs :
            backendAccepted[m] /\ outboxPhase[m] = "none" /\ snapLastDelivSeq < outboxAck[m])
     ELSE
       /\ waitPc' = "idle"
       /\ waitStaleCand' = FALSE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

\* Step 4: commands.mjs:217 re-checks readFinal(run) before waking caller as running
WaitRecheckFinal ==
  /\ waitPc = "reread_snap"
  /\ LET wakes == ~finalExists
     IN /\ staleWakeup' = (staleWakeup \/ (wakes /\ waitStaleCand))
        /\ wokeAfterFinal' = (wokeAfterFinal \/ (wakes /\ finalExists))
        /\ waitPc' = "idle"
        /\ waitStaleCand' = FALSE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

WaitReset ==
  /\ waitPc \in {"read_snap1", "checked_outbox", "reread_snap"}
  /\ waitPc' = "idle"
  /\ waitStaleCand' = FALSE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, stopReason, closingStarted, draining, adapterIdle,
       bridgeClosed, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain>>

Next ==
  \/ \E m \in Msgs :
       \/ SendCheckRunning(m)
       \/ SendWriteOutbox(m)
       \/ WorkerFlushMarkWriting(m)
       \/ BridgeDeliverToReceiver(m)
       \/ ReceivePublishSuccess(m)
       \/ ReceivePublishFailure(m)
       \/ BridgeStartPassiveSubmit(m)
       \/ \E st \in {"submitted", "notSubmitted", "unknown"} : AdapterDelivery(m, st)
       \/ ConfirmTurnBoundaryByChild(m)
       \/ SettleSubWriteSnap(m)
       \/ SettleSubUnlink(m)
       \/ SettleSubRecheck(m)
       \/ SettleGapWrite(m)
       \/ SettleGapUnlink(m)
       \/ SettleGapEvent(m)
       \/ ChildReceiveImmediate(m)
       \/ ObserveRunDrainOutbox(m)
  \/ ChildSendParent
  \/ ChildReceiveWait
  \/ ChildReceiveTimeout
  \/ AdapterIdle
  \/ WorkerMaybeDrain
  \/ WorkerBeginClosing
  \/ WorkerResolveUnsettledOnExit
  \/ WorkerFinalOutboxSweep
  \/ WorkerPublishFinal
  \/ WorkerCrash
  \/ ObserveRunWriteFinal
  \/ WaitReadSnap1
  \/ WaitCheckOutboxEmpty
  \/ WaitRereadSnap
  \/ WaitRecheckFinal
  \/ WaitReset

Spec == Init /\ [][Next]_vars

(* ==================== SAFETY INVARIANTS ==================== *)

\* 1. At-most-once submission: never replay a parent message to child or adapter
NoDuplicateSubmission ==
  \A m \in Msgs : submitCount[m] <= 1

\* 2. Honest gap classification: never report notSubmitted once accepted or uncertainly in-flight
NoFalseNotSubmitted ==
  \A m \in Msgs :
    (backendAccepted[m] \/ uncertainInFlight[m]) =>
      EffectiveGapStatus(m) # "notSubmitted"

\* 3. Zero silent loss at terminal: every outbox message is either confirmed submitted
\*    (no gap, unlinked) OR honestly reported via gaps \cup outbox in eventReport(includeGaps=true)
NoSilentMessageLossAtTerminal ==
  finalExists =>
    \A m \in Msgs :
      everWrittenOutbox[m] =>
        \/ (backendAccepted[m] /\ outboxPhase[m] = "none" /\ gapStatus[m] = "none")
        \/ (EffectiveGapStatus(m) \in {"notSubmitted", "unknown"})

\* 4. No stale wakeup after delivery / no wakeup on already-terminal run:
\*    when awaitingParentSnapshot wakes the parent, it must neither wake with
\*    lastDeliveredSeq < ackSeq of an already-accepted & unlinked input,
\*    nor wake as state="running" awaiting_parent=true while final.json is already on disk
NoStaleWakeupAfterDelivery ==
  ~staleWakeup

NoWakeupAfterTerminalFinal ==
  ~wokeAfterFinal

\* 5. No lost awaitingParent signal: when quiescent in running state and child is blocked in
\*    receive_parent with no queued input, snapshot.json MUST publish awaitingParent = TRUE
NoLostAwaitingParentSignal ==
  (workerAlive /\ workerPhase = "running" /\ ~AdapterClosing /\ ~stopReason /\ ~draining
   /\ ~HasActiveSettle /\ BridgeAwaitingParent) =>
    snapAwaiting

\* 6. Drain protocol discipline: drain sent at most once and never followed by a message frame
DrainProtocolDiscipline ==
  /\ drainCount <= 1
  /\ ~msgSentAfterDrain

=============================================================================
