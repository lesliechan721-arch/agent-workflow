----------------------------- MODULE ProcessLock -----------------------------
(*
  Faithful formal model of the AW_HOME process lock & stale recovery protocol:
    - packages/cli/src/utils/process-lock.ts (acquireProcessLock, lease.release,
      tryRecoverLock, ownerIsRecoverable)
    - packages/cli/src/utils/aw-home-mutation-lock.ts (withAwHomeMutationLock,
      releaseMutationLease)

  Protocol summary:
    1. Acquire: fail-closed non-directory lstat pre-check (assertLockPathNotNonDirectory),
       prepare private sibling stageDir (<lockPath>.stage-<token>[-<attempt>]) containing
       owner-<token>.json, re-run assertLockPathNotNonDirectory, then atomically publish
       via rename(stageDir, lockPath).
       - Missing lockPath: succeeds atomically on all OSes (or enters recovery on Windows
         transient EPERM/EACCES/EBUSY pre-check or rename contention).
       - Non-empty lockPath: fails atomically (ENOTEMPTY/EEXIST/EPERM) on POSIX & Windows.
       - Empty lockPath: non-deterministically succeeds (POSIX empty-dir replace)
         or fails (Windows MoveFileExW onto existing dir -> enters tryRecoverLock).
       - Blocked stageDir cleanup rotates to a fresh sibling stageDir and flushes pending
         stage directories in finally (strictly disjoint from lockPath).
    2. Release: lstat + read & verify lockPath/owner-<token>.json ->
       unlink(lockPath/owner-<token>.json) -> rmdir(lockPath) ignoring ENOENT/ENOTEMPTY.
    3. Recovery (4-state LockRecoveryOutcome: recovered | busy | missing | transient):
       lstat + readdir(lockPath) ->
         - missing lockPath -> missing
         - empty dir -> rmdir(lockPath) ignoring ENOENT/ENOTEMPTY
         - owner-<tok>.json -> lstat + readOwnerFile + ownerIsRecoverable ->
           unlink(lockPath/owner-<tok>.json) ignoring ENOENT ->
           rmdir(lockPath) ignoring ENOENT/ENOTEMPTY
         - transient contention (EBUSY or win32 EPERM/EACCES) at any recovery syscall ->
           aborts recovery without mutating lockPath, returning transient so the acquirer
           either re-enters tryRecoverLock (tryPublishFirst = false) or exits once
           MAX_TRANSIENT_RECOVERY_RETRIES (8) is exceeded.
*)

EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  Procs,        \* Finite set of symmetric OS PID slots (model values)
  NoProc,       \* Sentinel non-process model value
  MaxTokens,    \* Max lock generations (distinct UUID tokens)
  MaxCrashes,   \* Max process crashes (SIGKILL) across a trace
  MaxIncarn     \* Max PID-reuse incarnations per PID slot

Symmetry == Permutations(Procs)

NoOwner == [token |-> 0, pid |-> NoProc, startId |-> 0]
NoKey == 0  \* entry keys inside lockPath are unique token ints: owner-<tok>.json

EmptyMap == [x \in {} |-> NoOwner]
MapPut(m, k, v) == [x \in (DOMAIN m) \cup {k} |-> IF x = k THEN v ELSE m[x]]
MapDel(m, k) == [x \in (DOMAIN m) \ {k} |-> m[x]]

VARIABLES
  \* Filesystem state for lockPath
  dirExists,              \* BOOLEAN
  dirFiles,               \* Map: token -> owner record ([token, pid, startId])
  dirId,                  \* Ghost: token of generation that created current lockPath (0 if absent)

  \* OS process & PID-reuse state
  alive,                  \* [Procs -> BOOLEAN]
  incarn,                 \* [Procs -> 1..MaxIncarn]

  \* Per-process PC & local state
  pc,                     \* [Procs -> PC]
  myOwner,                \* [Procs -> owner record or NoOwner]
  recTargetTok,           \* [Procs -> 0..MaxTokens]: specific owner-<tok>.json chosen for recovery

  \* Counters & ghost safety observers
  nextToken,              \* 1..(MaxTokens + 1)
  crashesLeft,            \* 0..MaxCrashes
  illegalCrossGenDirDel,  \* Ghost: rmdir deleted lockPath while a live process is holding
  spuriousReleaseError    \* Ghost: live holder's owner-<tok>.json vanished or mismatched on release

vars == <<
  dirExists, dirFiles, dirId,
  alive, incarn,
  pc, myOwner, recTargetTok,
  nextToken, crashesLeft,
  illegalCrossGenDirDel, spuriousReleaseError
>>

OwnerIsRecoverable(o) ==
  (~alive[o.pid]) \/ (incarn[o.pid] # o.startId)

OwnerMatchesCurrentLive(o) ==
  alive[o.pid] /\ (incarn[o.pid] = o.startId)

ClearLocals(p) ==
  /\ myOwner' = [myOwner EXCEPT ![p] = NoOwner]
  /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]

Init ==
  /\ dirExists = FALSE
  /\ dirFiles = EmptyMap
  /\ dirId = 0
  /\ alive = [p \in Procs |-> TRUE]
  /\ incarn = [p \in Procs |-> 1]
  /\ pc = [p \in Procs |-> "idle"]
  /\ myOwner = [p \in Procs |-> NoOwner]
  /\ recTargetTok = [p \in Procs |-> NoKey]
  /\ nextToken = 1
  /\ crashesLeft = MaxCrashes
  /\ illegalCrossGenDirDel = FALSE
  /\ spuriousReleaseError = FALSE

(*
  AcquireRename (process-lock.ts:acquireProcessLock -> assertLockPathNotNonDirectory +
  fileSystem.rename(stageDir, lockPath)):
  - Missing lockPath: succeeds atomically (or enters tryRecoverLock via
    AcquireTransientToRecovery on transient pre-check / Windows rename contention).
  - Empty lockPath: POSIX succeeds (AcquireRenameSuccess), Windows fails (AcquireRenameContended).
    Both transitions are enabled so a single TLC run verifies both OS semantics.
  - Non-empty lockPath: fails atomically (or hits transient pre-check contention) and enters
    tryRecoverLock (AcquireRenameContended).
*)
AcquireRenameSuccess(p) ==
  /\ alive[p]
  /\ pc[p] = "idle"
  /\ nextToken <= MaxTokens
  /\ (~dirExists \/ DOMAIN dirFiles = {})
  /\ LET tok == nextToken
         own == [token |-> tok, pid |-> p, startId |-> incarn[p]]
     IN /\ dirExists' = TRUE
        /\ dirFiles' = MapPut(EmptyMap, tok, own)
        /\ dirId' = tok
        /\ myOwner' = [myOwner EXCEPT ![p] = own]
        /\ nextToken' = nextToken + 1
        /\ pc' = [pc EXCEPT ![p] = "holding"]
        /\ UNCHANGED <<alive, incarn, recTargetTok, crashesLeft,
                       illegalCrossGenDirDel, spuriousReleaseError>>

AcquireRenameContended(p) ==
  /\ alive[p]
  /\ pc[p] = "idle"
  /\ dirExists
  /\ pc' = [pc EXCEPT ![p] = "rec_readdir"]
  /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, recTargetTok,
                 nextToken, crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

(*
  Transient pre-staging/pre-rename lstat(lockPath) or Windows rename() contention
  (EBUSY or win32 EPERM/EACCES) when lockPath is absent/delete-pending, or a poller
  with tryPublishFirst = false re-entering tryRecoverLock after lockPath vanished.
*)
AcquireTransientToRecovery(p) ==
  /\ alive[p]
  /\ pc[p] = "idle"
  /\ ~dirExists
  /\ pc' = [pc EXCEPT ![p] = "rec_readdir"]
  /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, recTargetTok,
                 nextToken, crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

(* Release Step 1 (process-lock.ts:lease.release): lstat + readOwnerFile + verify token/identity *)
ReleaseVerifyOwner(p) ==
  /\ alive[p]
  /\ pc[p] = "holding"
  /\ LET tok == myOwner[p].token
     IN IF dirExists /\ tok \in DOMAIN dirFiles /\ dirFiles[tok] = myOwner[p] THEN
          /\ pc' = [pc EXCEPT ![p] = "rel_unlink"]
          /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, recTargetTok,
                         nextToken, crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>
        ELSE
          /\ spuriousReleaseError' = TRUE
          /\ pc' = [pc EXCEPT ![p] = "idle"]
          /\ ClearLocals(p)
          /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, nextToken, crashesLeft,
                         illegalCrossGenDirDel>>

(* Release Step 2 (process-lock.ts:lease.release): unlink(lockPath/owner-<token>.json) *)
ReleaseUnlinkOwner(p) ==
  /\ alive[p]
  /\ pc[p] = "rel_unlink"
  /\ LET tok == myOwner[p].token
     IN IF dirExists /\ tok \in DOMAIN dirFiles THEN
          /\ dirFiles' = MapDel(dirFiles, tok)
          /\ pc' = [pc EXCEPT ![p] = "rel_rmdir"]
          /\ UNCHANGED <<dirExists, dirId, alive, incarn, myOwner, recTargetTok,
                         nextToken, crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>
        ELSE
          /\ spuriousReleaseError' = TRUE
          /\ pc' = [pc EXCEPT ![p] = "idle"]
          /\ ClearLocals(p)
          /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, nextToken, crashesLeft,
                         illegalCrossGenDirDel>>

(* Release Step 3 (process-lock.ts:lease.release): rmdir(lockPath) ignoring ENOENT/ENOTEMPTY *)
ReleaseRmdir(p) ==
  /\ alive[p]
  /\ pc[p] = "rel_rmdir"
  /\ IF dirExists /\ DOMAIN dirFiles = {} THEN
       /\ dirExists' = FALSE
       /\ dirId' = 0
       /\ illegalCrossGenDirDel' = (illegalCrossGenDirDel \/
            \E q \in Procs : alive[q] /\ pc[q] = "holding")
     ELSE
       /\ UNCHANGED <<dirExists, dirId, illegalCrossGenDirDel>>
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ ClearLocals(p)
  /\ UNCHANGED <<dirFiles, alive, incarn, nextToken, crashesLeft, spuriousReleaseError>>

(* Recovery Step 1 (process-lock.ts:tryRecoverLock): lstat(lockPath) + readdir(lockPath) *)
RecReaddir(p) ==
  /\ alive[p]
  /\ pc[p] = "rec_readdir"
  /\ IF ~dirExists THEN
       /\ pc' = [pc EXCEPT ![p] = "idle"]
       /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]
       /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, nextToken,
                      crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>
     ELSE IF DOMAIN dirFiles = {} THEN
       /\ pc' = [pc EXCEPT ![p] = "rec_rmdir"]
       /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]
       /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, nextToken,
                      crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>
     ELSE
       \E tok \in DOMAIN dirFiles :
         /\ recTargetTok' = [recTargetTok EXCEPT ![p] = tok]
         /\ pc' = [pc EXCEPT ![p] = "rec_read_owner"]
         /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, nextToken,
                        crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

(* Recovery Step 2 (process-lock.ts:tryRecoverLock): lstat + readOwnerFile + ownerIsRecoverable *)
RecReadOwner(p) ==
  /\ alive[p]
  /\ pc[p] = "rec_read_owner"
  /\ LET tok == recTargetTok[p]
     IN IF ~dirExists \/ tok \notin DOMAIN dirFiles THEN
          \* ENOENT during lstat/readOwnerFile skips unlink and falls through to rmdir(lockPath)
          /\ pc' = [pc EXCEPT ![p] = "rec_rmdir"]
          /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]
          /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, nextToken,
                         crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>
        ELSE IF dirFiles[tok].token = tok /\ OwnerIsRecoverable(dirFiles[tok]) THEN
          /\ pc' = [pc EXCEPT ![p] = "rec_unlink_owner"]
          /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, recTargetTok,
                         nextToken, crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>
        ELSE
          /\ pc' = [pc EXCEPT ![p] = "idle"]
          /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]
          /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, nextToken,
                         crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

(* Recovery Step 3 (process-lock.ts:tryRecoverLock): unlink(lockPath/owner-<tok>.json) *)
RecUnlinkOwner(p) ==
  /\ alive[p]
  /\ pc[p] = "rec_unlink_owner"
  /\ LET tok == recTargetTok[p]
     IN IF dirExists /\ tok \in DOMAIN dirFiles THEN
          /\ dirFiles' = MapDel(dirFiles, tok)
          /\ pc' = [pc EXCEPT ![p] = "rec_rmdir"]
          /\ UNCHANGED <<dirExists, dirId, alive, incarn, myOwner, recTargetTok, nextToken,
                         crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>
        ELSE
          \* ENOENT ignored: another recoverer already removed this token file
          /\ pc' = [pc EXCEPT ![p] = "rec_rmdir"]
          /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, recTargetTok,
                         nextToken, crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

(* Recovery Step 4 (process-lock.ts:tryRecoverLock): rmdir(lockPath) ignoring ENOENT/ENOTEMPTY *)
RecRmdir(p) ==
  /\ alive[p]
  /\ pc[p] = "rec_rmdir"
  /\ IF dirExists /\ DOMAIN dirFiles = {} THEN
       /\ dirExists' = FALSE
       /\ dirId' = 0
       /\ illegalCrossGenDirDel' = (illegalCrossGenDirDel \/
            \E q \in Procs : alive[q] /\ pc[q] = "holding")
     ELSE
       /\ UNCHANGED <<dirExists, dirId, illegalCrossGenDirDel>>
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]
  /\ UNCHANGED <<dirFiles, alive, incarn, myOwner, nextToken, crashesLeft, spuriousReleaseError>>

(*
  Recovery transient contention (process-lock.ts:tryRecoverLock -> { kind: 'transient' }):
  EBUSY or win32 EPERM/EACCES during lstat/readdir/readOwnerFile/unlink/rmdir aborts the
  current recovery attempt without mutating lockPath. The acquirer either sets
  tryPublishFirst = false and re-enters tryRecoverLock (RecTransientRetry), or exits
  acquireProcessLock on MAX_TRANSIENT_RECOVERY_RETRIES / timeout / abort (RecTransientExit).
*)
RecTransientRetry(p) ==
  /\ alive[p]
  /\ pc[p] \in {"rec_read_owner", "rec_unlink_owner", "rec_rmdir"}
  /\ pc' = [pc EXCEPT ![p] = "rec_readdir"]
  /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]
  /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, nextToken,
                 crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

RecTransientExit(p) ==
  /\ alive[p]
  /\ pc[p] \in {"rec_readdir", "rec_read_owner", "rec_unlink_owner", "rec_rmdir"}
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ recTargetTok' = [recTargetTok EXCEPT ![p] = NoKey]
  /\ UNCHANGED <<dirExists, dirFiles, dirId, alive, incarn, myOwner, nextToken,
                 crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

Crash(p) ==
  /\ alive[p]
  /\ pc[p] # "idle"
  /\ crashesLeft > 0
  /\ alive' = [alive EXCEPT ![p] = FALSE]
  /\ pc' = [pc EXCEPT ![p] = "crashed"]
  /\ crashesLeft' = crashesLeft - 1
  /\ ClearLocals(p)
  /\ UNCHANGED <<dirExists, dirFiles, dirId, incarn, nextToken,
                 illegalCrossGenDirDel, spuriousReleaseError>>

RespawnPidReuse(p) ==
  /\ ~alive[p]
  /\ incarn[p] < MaxIncarn
  /\ alive' = [alive EXCEPT ![p] = TRUE]
  /\ incarn' = [incarn EXCEPT ![p] = @ + 1]
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<dirExists, dirFiles, dirId, myOwner, recTargetTok, nextToken,
                 crashesLeft, illegalCrossGenDirDel, spuriousReleaseError>>

Next ==
  \E p \in Procs :
    \/ AcquireRenameSuccess(p)
    \/ AcquireRenameContended(p)
    \/ AcquireTransientToRecovery(p)
    \/ ReleaseVerifyOwner(p)
    \/ ReleaseUnlinkOwner(p)
    \/ ReleaseRmdir(p)
    \/ RecReaddir(p)
    \/ RecReadOwner(p)
    \/ RecUnlinkOwner(p)
    \/ RecRmdir(p)
    \/ RecTransientRetry(p)
    \/ RecTransientExit(p)
    \/ Crash(p)
    \/ RespawnPidReuse(p)

Spec == Init /\ [][Next]_vars

(* ==================== SAFETY INVARIANTS ==================== *)

MutualExclusion ==
  \A p1, p2 \in Procs :
    (pc[p1] = "holding" /\ pc[p2] = "holding") => p1 = p2

LiveHolderNotDeleted ==
  \A p \in Procs :
    pc[p] = "holding" =>
      /\ dirExists
      /\ myOwner[p].token \in DOMAIN dirFiles
      /\ dirFiles[myOwner[p].token] = myOwner[p]

NoIllegalCrossGenDirDeletion ==
  ~illegalCrossGenDirDel

NoSpuriousReleaseError ==
  ~spuriousReleaseError

SingleOwnerFileAtMost ==
  Cardinality(DOMAIN dirFiles) <= 1

AllAliveIdle ==
  \A p \in Procs : alive[p] => pc[p] = "idle"

NoAbandonedLiveOwnerDeadlock ==
  (AllAliveIdle /\ dirExists) =>
    \A k \in DOMAIN dirFiles : ~OwnerMatchesCurrentLive(dirFiles[k])

=============================================================================
