---------------------------- MODULE SubagentComm ----------------------------
(*
  Faithful formal model of the Agent Subagent Adapter v8 bidirectional
  communication, startup paused-bridge activation, adapter-exit synchronous
  bridge close, outbox/gap accounting, awaitingParent wakeup, drain,
  and workerLost crash-recovery protocol:
    - plugins/agent-subagent/commands/scripts/worker.mjs
      (state, event, closeBridge, maybeDrain, settleOutbox, flushOutbox,
       submitInput, confirmPendingTurnBoundaryDelivery, acceptEvent [ready/
       idle/delivery/closing/result], createChildBridge(startPaused: true),
       child.once('exit'), main loop & shutdown cleanup)
    - plugins/agent-subagent/commands/scripts/runtime/adapter-channel.mjs
      (createChildChannel: updateAwaitingParent, schedule, receive, close,
       handleRequest, acceptInput;
       createChildBridge: paused/active/closed phase machine, channelCanSubmitInput,
       scan/activeScan, idempotent activate, close inFlightScan wait)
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
  snapState,         \* "starting" | "running" | "closing" | "terminal"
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
  workerPhase,       \* "starting" | "ready_binding" | "ready_activate" | "running"
                     \* | "closing" | "cleanup" | "done" | "crashed"
  ready,             \* BOOLEAN: worker.mjs ready flag
  commEnabled,       \* BOOLEAN: worker.mjs communicationEnabled flag
  adapterExited,     \* BOOLEAN: worker.mjs exited flag (child.once('exit'), pipes may still be open)
  stopReason,        \* BOOLEAN
  closingStarted,    \* BOOLEAN
  draining,          \* BOOLEAN
  adapterIdle,       \* BOOLEAN
  bridgePhase,       \* "paused" | "active" | "closed" (adapter-channel.mjs createChildBridge phase)
  earlySendHeld,     \* BOOLEAN: early child send_parent .request.json held in bridge/ before scan
  earlyRecvHeld,     \* BOOLEAN: early child receive_parent .request.json held in bridge/ before scan
  scanInFlight,      \* BOOLEAN: createChildBridge activeScan awaiting fs.readdir(directory)
  receiving,         \* BOOLEAN: child currently blocked in receive_parent
  receiveLock,       \* BOOLEAN: adapter-channel receiveFinished barrier
  receiveMsg,        \* 0 \cup Msgs: message currently completing explicit receive settle
  bridgeStatus,      \* [Msgs -> {"none", "flushing", "in_queue", "delivering_recv", "in_adapter", "settled"}]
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
  msgSentAfterDrain, \* BOOLEAN: ghost violation detector for protocol.mjs:106
  bridgeReactivated, \* BOOLEAN: ghost detector for closed -> active reactivation
  childHandledAfterCloseOrExit, \* BOOLEAN: ghost detector for post-close/post-exit child dispatch
  deliveredAfterExit \* BOOLEAN: ghost detector for delivering parent input after adapter exit

vars == <<
  snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
  outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
  sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
  workerAlive, workerPhase, ready, commEnabled, adapterExited,
  stopReason, closingStarted, draining, adapterIdle,
  bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
  receiving, receiveLock, receiveMsg,
  bridgeStatus, settlePc, settleOutcome, confirmedByChild,
  childMsgsSent, crashesLeft,
  everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
  drainCount, msgSentAfterDrain, bridgeReactivated,
  childHandledAfterCloseOrExit, deliveredAfterExit
>>

HasFlushing == \E m \in Msgs : bridgeStatus[m] = "flushing"
HasQueuedBridgeInput == \E m \in Msgs : bridgeStatus[m] = "in_queue"
HasInAdapter == \E m \in Msgs : bridgeStatus[m] = "in_adapter"
HasActiveSettle == \E m \in Msgs : settlePc[m] # "none"
OutboxEmptyOnDisk == \A m \in Msgs : outboxPhase[m] = "none"

\* Bridge predicate adapter-channel.mjs:31 (with paused bridge unable to enter receiving)
BridgeAwaitingParent == (bridgePhase = "active") /\ receiving /\ (~HasQueuedBridgeInput)

\* worker.mjs:58 adapterClosing()
AdapterClosing == closingStarted \/ workerPhase \in {"closing", "cleanup", "done"}

\* adapter-channel.mjs:174-176 channelCanSubmitInput + worker.mjs:418-423 canSubmitInput()
CanPassiveSubmit ==
  /\ bridgePhase = "active"
  /\ ready /\ commEnabled /\ ~draining /\ ~AdapterClosing /\ ~stopReason /\ ~adapterExited
  /\ (PassiveMode = "in-turn" \/ (PassiveMode = "turn-boundary" /\ adapterIdle))

\* Effective delivery gap view synthesized by commands.mjs:189-205 eventReport(includeGaps=true)
EffectiveGapStatus(m) ==
  IF gapStatus[m] # "none" THEN gapStatus[m]
  ELSE IF outboxPhase[m] = "queued" THEN "notSubmitted"
  ELSE IF outboxPhase[m] = "writing" THEN "unknown"
  ELSE "none"

Init ==
  /\ snapState = "starting"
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
  /\ workerPhase = "starting"
  /\ ready = FALSE
  /\ commEnabled = FALSE
  /\ adapterExited = FALSE
  /\ stopReason = FALSE
  /\ closingStarted = FALSE
  /\ draining = FALSE
  /\ adapterIdle = FALSE
  /\ bridgePhase = "paused"
  /\ earlySendHeld = FALSE
  /\ earlyRecvHeld = FALSE
  /\ scanInFlight = FALSE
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
  /\ bridgeReactivated = FALSE
  /\ childHandledAfterCloseOrExit = FALSE
  /\ deliveredAfterExit = FALSE

(* ==================== 0. STARTUP, READY & PAUSED BRIDGE ACTIVATION ==================== *)

\* Window A/B: child tool writes .request.json to bridge/ while createChildBridge(startPaused: true) is paused
ChildQueueEarlySend ==
  /\ workerAlive /\ ~adapterExited /\ bridgePhase = "paused"
  /\ ~earlySendHeld /\ childMsgsSent < MaxChildMsgs
  /\ earlySendHeld' = TRUE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

ChildQueueEarlyRecv ==
  /\ workerAlive /\ ~adapterExited /\ bridgePhase = "paused"
  /\ ~earlyRecvHeld
  /\ earlyRecvHeld' = TRUE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:319-320 acceptEvent('ready') Step 1: begin await saveBinding(...) (Window B)
WorkerReadySaveBinding ==
  /\ workerAlive /\ workerPhase = "starting"
  /\ workerPhase' = "ready_binding"
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:321-329 acceptEvent('ready') Step 2: set ready/commEnabled, close bridge if unsupported,
\* and publish snapshot.json (state = stopReason || exited ? 'closing' : 'running')
WorkerReadyWriteSnap(supported) ==
  /\ workerAlive /\ workerPhase = "ready_binding"
  /\ supported \in {TRUE, FALSE}
  /\ ready' = TRUE
  /\ commEnabled' = supported
  /\ bridgePhase' = IF ~supported THEN "closed" ELSE bridgePhase
  /\ earlySendHeld' = IF ~supported /\ ~scanInFlight THEN FALSE ELSE earlySendHeld
  /\ earlyRecvHeld' = IF ~supported /\ ~scanInFlight THEN FALSE ELSE earlyRecvHeld
  /\ snapState' = IF stopReason \/ adapterExited THEN "closing" ELSE "running"
  /\ workerPhase' = "ready_activate"
  /\ UNCHANGED <<
       snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       scanInFlight, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:330-331 acceptEvent('ready') Step 3: activate paused bridge only if enabled & live
WorkerReadyActivate ==
  /\ workerAlive /\ workerPhase = "ready_activate"
  /\ LET shouldActivate == commEnabled /\ ~stopReason /\ ~draining /\ ~AdapterClosing /\ ~adapterExited
     IN /\ IF shouldActivate THEN
             \* adapter-channel.mjs:249-255 activate() is idempotent (if phase !== 'paused' return)
             /\ bridgePhase' = IF bridgePhase = "paused" THEN "active" ELSE bridgePhase
             /\ UNCHANGED <<earlySendHeld, earlyRecvHeld, bridgeReactivated>>
           ELSE IF adapterExited THEN
             /\ bridgePhase' = "closed"
             /\ earlySendHeld' = IF ~scanInFlight THEN FALSE ELSE earlySendHeld
             /\ earlyRecvHeld' = IF ~scanInFlight THEN FALSE ELSE earlyRecvHeld
             /\ UNCHANGED bridgeReactivated
           ELSE
             UNCHANGED <<bridgePhase, earlySendHeld, earlyRecvHeld, bridgeReactivated>>
        /\ workerPhase' = IF stopReason THEN "closing" ELSE "running"
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       scanInFlight, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* adapter-channel.mjs:199-205 scan(): begins fs.readdir(directory) for held early requests
BridgeScanStart ==
  /\ workerAlive /\ bridgePhase = "active" /\ ~scanInFlight
  /\ (earlySendHeld \/ earlyRecvHeld)
  /\ scanInFlight' = TRUE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* adapter-channel.mjs:205,268-276: scan sees phase !== 'active' after readdir & aborts;
\* close() awaits inFlightScan and settles remaining unhandled requests as closed.
BridgeScanFinishAbort ==
  /\ workerAlive /\ scanInFlight /\ bridgePhase # "active"
  /\ scanInFlight' = FALSE
  /\ earlySendHeld' = FALSE
  /\ earlyRecvHeld' = FALSE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* adapter-channel.mjs:205-212: scan completes while active and dispatches held early send_parent
BridgeScanDispatchSend ==
  /\ workerAlive /\ scanInFlight /\ bridgePhase = "active"
  /\ earlySendHeld /\ ~draining /\ ~AdapterClosing /\ ~stopReason /\ ~adapterExited
  /\ ~receiveLock /\ childMsgsSent < MaxChildMsgs
  /\ \A m \in Msgs : ~(PassiveMode = "turn-boundary" /\ bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m])
  /\ scanInFlight' = FALSE
  /\ earlySendHeld' = FALSE
  /\ eventSeq' = eventSeq + 1
  /\ childMsgsSent' = childMsgsSent + 1
  /\ childHandledAfterCloseOrExit' = (childHandledAfterCloseOrExit \/ bridgePhase # "active" \/ adapterExited)
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlyRecvHeld,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       crashesLeft, everWrittenOutbox, backendAccepted, uncertainInFlight,
       submitCount, drainCount, msgSentAfterDrain, bridgeReactivated,
       deliveredAfterExit>>

\* adapter-channel.mjs:205-212: scan completes while active and dispatches held early receive_parent (blocks)
BridgeScanDispatchRecvWait ==
  /\ workerAlive /\ scanInFlight /\ bridgePhase = "active"
  /\ earlyRecvHeld /\ ~receiving /\ ~receiveLock /\ ~HasQueuedBridgeInput
  /\ \A m \in Msgs : ~(PassiveMode = "turn-boundary" /\ bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m])
  /\ scanInFlight' = FALSE
  /\ earlyRecvHeld' = FALSE
  /\ receiving' = TRUE
  /\ receiveLock' = TRUE
  /\ snapAwaiting' = IF ~AdapterClosing /\ ~stopReason /\ ~adapterExited THEN TRUE ELSE snapAwaiting
  /\ childHandledAfterCloseOrExit' = (childHandledAfterCloseOrExit \/ bridgePhase # "active" \/ adapterExited)
  /\ UNCHANGED <<
       snapState, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       deliveredAfterExit>>

\* adapter-channel.mjs:205-212 + 42-45: scan dispatches held early receive_parent & finds queued input
BridgeScanDispatchRecvImmediate(m) ==
  /\ workerAlive /\ scanInFlight /\ bridgePhase = "active"
  /\ earlyRecvHeld /\ ~receiving /\ ~receiveLock
  /\ bridgeStatus[m] = "in_queue"
  /\ scanInFlight' = FALSE
  /\ earlyRecvHeld' = FALSE
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "delivering_recv"]
  /\ receiveLock' = TRUE
  /\ receiveMsg' = m
  /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = TRUE]
  /\ submitCount' = [submitCount EXCEPT ![m] = @ + 1]
  /\ childHandledAfterCloseOrExit' = (childHandledAfterCloseOrExit \/ bridgePhase # "active" \/ adapterExited)
  /\ deliveredAfterExit' = (deliveredAfterExit \/ adapterExited)
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, receiving,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted,
       drainCount, msgSentAfterDrain, bridgeReactivated>>

(* ==================== 1. PARENT SEND (commands.mjs:379-397) ==================== *)

\* Step 1: observeRun sees non-terminal running state with communication enabled
\* (commands.mjs:384-388 rejects starting as runNotReady and unsupported as communicationUnsupported)
SendCheckRunning(m) ==
  /\ sendPc[m] = "idle"
  /\ ~finalExists /\ workerAlive /\ snapState = "running" /\ ready /\ commEnabled
  \* Break permutation symmetry on message IDs without losing concurrent send interleavings:
  \* lower-numbered message checks first (both can still be concurrently in "checked").
  /\ \A k \in Msgs : k < m => sendPc[k] # "idle"
  /\ sendPc' = [sendPc EXCEPT ![m] = "checked"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

(* ==================== 2. WORKER FLUSH & BRIDGE DELIVERY ==================== *)

\* worker.mjs:128-136 flushOutbox Step 1: persist phase="writing" before bridge.acceptInput (never replayed)
\* Note: serialized sequentially on `writes` so at most one record is mid-flush at a time.
WorkerFlushMarkWriting(m) ==
  /\ workerAlive /\ workerPhase = "running"
  /\ ready /\ commEnabled
  /\ ~stopReason /\ ~draining /\ ~AdapterClosing /\ ~adapterExited /\ bridgePhase = "active"
  /\ ~HasFlushing
  /\ outboxPhase[m] = "queued"
  /\ bridgeStatus[m] = "none"
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "writing"]
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "flushing"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:138-145 + adapter-channel.mjs:139-148 flushOutbox Step 2: bridge.acceptInput()
\* If bridge closed while atomicJson(phase: 'writing') was in flight (e.g. child.once('exit')),
\* acceptInput returns unsubmitted (notSubmitted/runClosed) without delivering to receive/adapter.
WorkerFlushAcceptInput(m) ==
  /\ workerAlive /\ workerPhase \in {"running", "closing"}
  /\ bridgeStatus[m] = "flushing"
  /\ IF bridgePhase # "closed" THEN
       /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "in_queue"]
       /\ UNCHANGED <<settlePc, settleOutcome>>
     ELSE
       /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "settled"]
       /\ settleOutcome' = [settleOutcome EXCEPT ![m] = "notSubmitted"]
       /\ settlePc' = [settlePc EXCEPT ![m] = "gap_write"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* adapter-channel.mjs:42-45 schedule(): deliver queued input to waiting receive_parent
BridgeDeliverToReceiver(m) ==
  /\ workerAlive /\ bridgePhase = "active" /\ receiving
  /\ bridgeStatus[m] = "in_queue"
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "delivering_recv"]
  /\ receiving' = FALSE
  /\ receiveMsg' = m
  /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = TRUE]
  /\ submitCount' = [submitCount EXCEPT ![m] = @ + 1]
  /\ deliveredAfterExit' = (deliveredAfterExit \/ adapterExited)
  \* Note: we intentionally leave snapAwaiting unchanged here to stress the worst-case
  \* race where onAwaitingParentChange(false) has not yet landed before settleOutbox.
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiveLock,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit>>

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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* adapter-channel.mjs:47-60 + worker.mjs:150-191: passive delivery via writeFrame(message)
BridgeStartPassiveSubmit(m) ==
  /\ workerAlive /\ bridgePhase = "active" /\ ~receiving
  /\ PassiveMode # "none"
  /\ ~HasInAdapter
  /\ CanPassiveSubmit
  /\ bridgeStatus[m] = "in_queue"
  /\ adapterIdle' = FALSE
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "in_adapter"]
  /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = TRUE]
  /\ submitCount' = [submitCount EXCEPT ![m] = @ + 1]
  /\ msgSentAfterDrain' = (msgSentAfterDrain \/ (drainCount > 0))
  /\ deliveredAfterExit' = (deliveredAfterExit \/ adapterExited)
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted,
       drainCount, bridgeReactivated, childHandledAfterCloseOrExit>>

\* worker.mjs:334-358 acceptEvent('delivery'): legal even during closing before adapter exit
AdapterDelivery(m, st) ==
  /\ workerAlive /\ workerPhase \in {"running", "closing"}
  /\ bridgeStatus[m] = "in_adapter"
  /\ st \in {"submitted", "notSubmitted", "unknown"}
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "settled"]
  /\ IF confirmedByChild[m] THEN
       \* worker.mjs:338 already settled via confirmPendingTurnBoundaryDelivery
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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, submitCount, drainCount, msgSentAfterDrain,
       bridgeReactivated, childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:225-253 confirmPendingTurnBoundaryDelivery (triggered by child send/receive)
ConfirmTurnBoundaryByChild(m) ==
  /\ workerAlive /\ bridgePhase = "active" /\ ~AdapterClosing /\ ~stopReason /\ ~adapterExited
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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, childMsgsSent, crashesLeft,
       everWrittenOutbox, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

(* ==================== 3. SETTLE OUTBOX (worker.mjs:112-127, store.mjs:419-424) ==================== *)

\* Step 1 (submitted): write snapshot.json(awaitingParent=false, lastDeliveredSeq=max(..., ackSeq))
SettleSubWriteSnap(m) ==
  /\ workerAlive /\ settlePc[m] = "sub_snap"
  /\ snapAwaiting' = FALSE
  /\ snapLastDelivSeq' = Max(snapLastDelivSeq, outboxAck[m])
  /\ settlePc' = [settlePc EXCEPT ![m] = "sub_unlink"]
  /\ UNCHANGED <<
       snapState, eventSeq, outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* Step 2 (submitted): unlink outbox/<name>
SettleSubUnlink(m) ==
  /\ workerAlive /\ settlePc[m] = "sub_unlink"
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "none"]
  /\ settlePc' = [settlePc EXCEPT ![m] = "sub_recheck"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* Step 3 (submitted): worker.mjs:121 recheck bridge.isAwaitingParent() (with !exited) & release receiveFinished
SettleSubRecheck(m) ==
  /\ workerAlive /\ settlePc[m] = "sub_recheck"
  /\ snapAwaiting' = IF ~AdapterClosing /\ ~stopReason /\ ~adapterExited /\ BridgeAwaitingParent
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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* Step 1 (gap): store.mjs:421 atomicJson(gaps/<name>)
SettleGapWrite(m) ==
  /\ workerAlive /\ settlePc[m] = "gap_write"
  /\ gapStatus' = [gapStatus EXCEPT ![m] = settleOutcome[m]]
  /\ settlePc' = [settlePc EXCEPT ![m] = "gap_unlink"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* Step 2 (gap): store.mjs:422 unlink(outbox/<name>)
SettleGapUnlink(m) ==
  /\ workerAlive /\ settlePc[m] = "gap_unlink"
  /\ outboxPhase' = [outboxPhase EXCEPT ![m] = "none"]
  /\ settlePc' = [settlePc EXCEPT ![m] = "gap_event"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* Step 3 (gap): worker.mjs:124 event({ type: 'delivery', gap })
SettleGapEvent(m) ==
  /\ workerAlive /\ settlePc[m] = "gap_event"
  /\ eventSeq' = eventSeq + 1
  /\ settlePc' = [settlePc EXCEPT ![m] = "none"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

(* ==================== 4. CHILD TOOLS & IDLE / DRAIN ==================== *)

\* worker.mjs:402-408 + adapter-channel.mjs:104-110 child send_parent (normal active run)
ChildSendParent ==
  /\ workerAlive /\ bridgePhase = "active" /\ ~earlySendHeld
  /\ ready /\ commEnabled /\ ~draining /\ ~AdapterClosing /\ ~stopReason /\ ~adapterExited
  /\ ~receiveLock
  /\ childMsgsSent < MaxChildMsgs
  \* In turn-boundary mode, confirmPendingTurnBoundaryDelivery completes first (worker.mjs:406)
  /\ \A m \in Msgs : ~(PassiveMode = "turn-boundary" /\ bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m])
  /\ eventSeq' = eventSeq + 1
  /\ childMsgsSent' = childMsgsSent + 1
  /\ childHandledAfterCloseOrExit' = (childHandledAfterCloseOrExit \/ bridgePhase # "active" \/ adapterExited)
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       crashesLeft, everWrittenOutbox, backendAccepted, uncertainInFlight,
       submitCount, drainCount, msgSentAfterDrain, bridgeReactivated,
       deliveredAfterExit>>

\* adapter-channel.mjs:62-80, 102, 111-119 child receive_parent (no queued input -> blocks)
ChildReceiveWait ==
  /\ workerAlive /\ bridgePhase = "active" /\ ~earlyRecvHeld /\ ~receiving /\ ~receiveLock
  /\ ~HasQueuedBridgeInput
  \* In turn-boundary mode, onAwaitingParentChange(true) awaits confirmPendingTurnBoundaryDelivery first
  /\ \A m \in Msgs : ~(PassiveMode = "turn-boundary" /\ bridgeStatus[m] = "in_adapter" /\ ~confirmedByChild[m])
  /\ receiving' = TRUE
  /\ receiveLock' = TRUE
  /\ snapAwaiting' = IF ~AdapterClosing /\ ~stopReason /\ ~adapterExited THEN TRUE ELSE snapAwaiting
  /\ childHandledAfterCloseOrExit' = (childHandledAfterCloseOrExit \/ bridgePhase # "active" \/ adapterExited)
  /\ UNCHANGED <<
       snapState, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       deliveredAfterExit>>

\* adapter-channel.mjs:42-45 + 78 child receive_parent finds queued input immediately
ChildReceiveImmediate(m) ==
  /\ workerAlive /\ bridgePhase = "active" /\ ~earlyRecvHeld /\ ~receiving /\ ~receiveLock
  /\ bridgeStatus[m] = "in_queue"
  /\ bridgeStatus' = [bridgeStatus EXCEPT ![m] = "delivering_recv"]
  /\ receiveLock' = TRUE
  /\ receiveMsg' = m
  /\ uncertainInFlight' = [uncertainInFlight EXCEPT ![m] = TRUE]
  /\ submitCount' = [submitCount EXCEPT ![m] = @ + 1]
  /\ childHandledAfterCloseOrExit' = (childHandledAfterCloseOrExit \/ bridgePhase # "active" \/ adapterExited)
  /\ deliveredAfterExit' = (deliveredAfterExit \/ adapterExited)
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving,
       settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted,
       drainCount, msgSentAfterDrain, bridgeReactivated>>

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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:359-365 acceptEvent('idle') after flushOutbox sees no pending delivery or queued outbox
AdapterIdle ==
  /\ workerAlive /\ workerPhase = "running" /\ ready /\ commEnabled
  /\ PassiveMode # "none"
  /\ ~stopReason /\ ~draining /\ ~AdapterClosing /\ ~adapterExited
  /\ ~HasInAdapter /\ ~HasFlushing
  /\ \A m \in Msgs : outboxPhase[m] # "queued"
  /\ ~adapterIdle
  /\ adapterIdle' = TRUE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:103-111 maybeDrain: closes bridge and emits drain frame at most once (and never after exited)
WorkerMaybeDrain ==
  /\ workerAlive /\ workerPhase = "running"
  /\ adapterIdle /\ ~draining /\ ~stopReason /\ ~AdapterClosing
  /\ ~HasInAdapter /\ ~HasQueuedBridgeInput
  /\ \A m \in Msgs : bridgeStatus[m] \notin {"flushing", "delivering_recv"}
  /\ draining' = TRUE
  /\ adapterIdle' = FALSE
  /\ bridgePhase' = "closed"
  /\ earlySendHeld' = IF ~scanInFlight THEN FALSE ELSE earlySendHeld
  /\ earlyRecvHeld' = IF ~scanInFlight THEN FALSE ELSE earlyRecvHeld
  /\ receiving' = FALSE
  /\ receiveLock' = FALSE
  /\ snapAwaiting' = FALSE
  /\ drainCount' = IF ~adapterExited THEN drainCount + 1 ELSE drainCount
  /\ UNCHANGED <<
       snapState, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, scanInFlight, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

(* ==================== 5. ADAPTER EXIT, STOP, CLOSING, CLEANUP & CRASH ==================== *)

\* worker.mjs:457-460 child.once('exit'): sets exited=true and synchronously closes bridge
\* (even while a descendant keeps stdio pipes open so closed=false and loop continues briefly).
WorkerAdapterExit ==
  /\ workerAlive /\ ~adapterExited
  /\ workerPhase \in {"starting", "ready_binding", "ready_activate", "running", "closing"}
  /\ adapterExited' = TRUE
  /\ bridgePhase' = "closed"
  /\ receiving' = FALSE
  /\ receiveLock' = IF receiveMsg = 0 THEN FALSE ELSE receiveLock
  /\ earlySendHeld' = IF ~scanInFlight THEN FALSE ELSE earlySendHeld
  /\ earlyRecvHeld' = IF ~scanInFlight THEN FALSE ELSE earlyRecvHeld
  /\ bridgeStatus' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "settled" ELSE bridgeStatus[m]]
  /\ settleOutcome' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "notSubmitted" ELSE settleOutcome[m]]
  /\ settlePc' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "gap_write" ELSE settlePc[m]]
  \* Intentionally leave snapState and snapAwaiting unchanged here to model the async
  \* onAwaitingParentChange(false) / post-loop state('closing') window while pipes stay open.
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled,
       stopReason, closingStarted, draining, adapterIdle,
       scanInFlight, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:469-478 parent stop.json / deadline detected in main loop (can happen before or after ready)
WorkerRequestStop ==
  /\ workerAlive /\ ~stopReason
  /\ workerPhase \in {"starting", "ready_binding", "ready_activate", "running"}
  /\ stopReason' = TRUE
  /\ stopFile' = TRUE
  /\ adapterIdle' = FALSE
  /\ bridgePhase' = "closed"
  /\ receiving' = FALSE
  /\ receiveLock' = IF receiveMsg = 0 THEN FALSE ELSE receiveLock
  /\ earlySendHeld' = IF ~scanInFlight THEN FALSE ELSE earlySendHeld
  /\ earlyRecvHeld' = IF ~scanInFlight THEN FALSE ELSE earlyRecvHeld
  /\ snapState' = "closing"
  /\ snapAwaiting' = FALSE
  /\ workerPhase' = IF workerPhase = "running" THEN "closing" ELSE workerPhase
  /\ bridgeStatus' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "settled" ELSE bridgeStatus[m]]
  /\ settleOutcome' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "notSubmitted" ELSE settleOutcome[m]]
  /\ settlePc' = [m \in Msgs |->
       IF bridgeStatus[m] = "in_queue" THEN "gap_write" ELSE settlePc[m]]
  /\ UNCHANGED <<
       snapLastDelivSeq, eventSeq, outboxPhase, outboxAck, gapStatus, finalExists,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, ready, commEnabled, adapterExited,
       closingStarted, draining, scanInFlight, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* Adapter closing/result frame (worker.mjs:366-386) or post-exit/pre-ready loop break (worker.mjs:499,508)
\* Closes bridge: unattempted in_queue entries immediately settle as notSubmitted (adapter-channel.mjs:88);
\* in_adapter entries remain open for late delivery frame (worker.mjs:159-162).
WorkerBeginClosing ==
  /\ workerAlive
  /\ \/ workerPhase = "running"
     \/ (workerPhase = "starting" /\ (adapterExited \/ stopReason))
  /\ workerPhase' = "closing"
  /\ closingStarted' = TRUE
  /\ adapterIdle' = FALSE
  /\ bridgePhase' = "closed"
  /\ receiving' = FALSE
  /\ receiveLock' = IF receiveMsg = 0 THEN FALSE ELSE receiveLock
  /\ earlySendHeld' = IF ~scanInFlight THEN FALSE ELSE earlySendHeld
  /\ earlyRecvHeld' = IF ~scanInFlight THEN FALSE ELSE earlyRecvHeld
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
       workerAlive, ready, commEnabled, adapterExited,
       stopReason, draining, scanInFlight, receiveMsg,
       confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:511-515 post-loop: remaining unresolved adapter deliveries become unknown;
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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, confirmedByChild, childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:550-560 final outbox sweep once writes, closeBridge (inFlightScan) & outboxSettles finish
WorkerFinalOutboxSweep ==
  /\ workerAlive /\ workerPhase = "closing"
  /\ ~scanInFlight /\ ~HasInAdapter /\ ~HasActiveSettle
  /\ \A m \in Msgs : bridgeStatus[m] \notin {"flushing", "in_queue", "delivering_recv"}
  /\ workerPhase' = "cleanup"
  /\ gapStatus' = [m \in Msgs |->
       IF outboxPhase[m] = "queued" THEN "notSubmitted"
       ELSE IF outboxPhase[m] = "writing" THEN "unknown"
       ELSE gapStatus[m]]
  /\ outboxPhase' = [m \in Msgs |-> "none"]
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxAck, finalExists, stopFile, sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* worker.mjs:583-591 publish final.json, update snapshot.json, and exit cleanly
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
       ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* SIGKILL of worker at any point before normal exit (disk files frozen as-is)
WorkerCrash ==
  /\ workerAlive /\ crashesLeft > 0
  /\ workerAlive' = FALSE
  /\ workerPhase' = "crashed"
  /\ bridgePhase' = "closed"
  /\ scanInFlight' = FALSE
  /\ earlySendHeld' = FALSE
  /\ earlyRecvHeld' = FALSE
  /\ receiving' = FALSE
  /\ receiveLock' = FALSE
  /\ crashesLeft' = crashesLeft - 1
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, everWrittenOutbox, backendAccepted, uncertainInFlight,
       submitCount, drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* store.mjs:605-607 observeRun(readOnly=false) Step 1: atomically publish final.json (workerLost) FIRST
ObserveRunWriteFinal ==
  /\ ~workerAlive /\ ~finalExists
  /\ finalExists' = TRUE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, stopFile,
       sendPc, sendReply, waitPc, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* store.mjs:610-617 observeRun(readOnly=false) Step 2: drain remaining outbox/ entries into gaps/ AFTER final.json exists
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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

(* ==================== 6. PARENT WAIT awaitingParentSnapshot (commands.mjs:208-218) ==================== *)

\* Step 1: observeRun sees live worker, no final.json, state="running", awaitingParent=true
\* (store.mjs:588-603 returns synthetic workerLost final if !workerAlive)
WaitReadSnap1 ==
  /\ waitPc = "idle"
  /\ workerAlive /\ ~finalExists /\ snapState = "running" /\ snapAwaiting
  /\ waitPc' = "read_snap1"
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

\* Step 2: commands.mjs:210 confirms outbox/ is empty on disk
WaitCheckOutboxEmpty ==
  /\ waitPc = "read_snap1"
  /\ OutboxEmptyOnDisk
  /\ waitPc' = "checked_outbox"
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, waitStaleCand, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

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
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

WaitReset ==
  /\ waitPc \in {"read_snap1", "checked_outbox", "reread_snap"}
  /\ waitPc' = "idle"
  /\ waitStaleCand' = FALSE
  /\ UNCHANGED <<
       snapState, snapAwaiting, snapLastDelivSeq, eventSeq,
       outboxPhase, outboxAck, gapStatus, finalExists, stopFile,
       sendPc, sendReply, staleWakeup, wokeAfterFinal,
       workerAlive, workerPhase, ready, commEnabled, adapterExited,
       stopReason, closingStarted, draining, adapterIdle,
       bridgePhase, earlySendHeld, earlyRecvHeld, scanInFlight,
       receiving, receiveLock, receiveMsg,
       bridgeStatus, settlePc, settleOutcome, confirmedByChild,
       childMsgsSent, crashesLeft,
       everWrittenOutbox, backendAccepted, uncertainInFlight, submitCount,
       drainCount, msgSentAfterDrain, bridgeReactivated,
       childHandledAfterCloseOrExit, deliveredAfterExit>>

Next ==
  \/ ChildQueueEarlySend
  \/ ChildQueueEarlyRecv
  \/ WorkerReadySaveBinding
  \/ \E supported \in {TRUE, FALSE} : WorkerReadyWriteSnap(supported)
  \/ WorkerReadyActivate
  \/ BridgeScanStart
  \/ BridgeScanFinishAbort
  \/ BridgeScanDispatchSend
  \/ BridgeScanDispatchRecvWait
  \/ \E m \in Msgs :
       \/ BridgeScanDispatchRecvImmediate(m)
       \/ SendCheckRunning(m)
       \/ SendWriteOutbox(m)
       \/ WorkerFlushMarkWriting(m)
       \/ WorkerFlushAcceptInput(m)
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
  \/ WorkerAdapterExit
  \/ WorkerRequestStop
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

\* 7. Startup paused-bridge discipline: bridge never activates, accepts child requests,
\*    or publishes awaitingParent before ready settles with communication enabled, and never reactivates
PausedBridgeUntilReadySettled ==
  /\ (~ready \/ ~commEnabled \/ snapState = "starting") =>
       /\ bridgePhase # "active"
       /\ ~receiving
       /\ ~HasInAdapter
       /\ childMsgsSent = 0
       /\ ~snapAwaiting
  /\ ~bridgeReactivated

\* 8. Adapter-exit synchronous bridge close: once child.once('exit') fires (even while
\*    descendants keep pipes open), bridge is synchronously closed, no receive waiter remains,
\*    no post-close/post-exit child dispatch occurs, and no parent input is delivered after exit
AdapterExitBridgeSync ==
  /\ adapterExited => (bridgePhase = "closed" /\ ~receiving)
  /\ ~childHandledAfterCloseOrExit
  /\ ~deliveredAfterExit

=============================================================================
