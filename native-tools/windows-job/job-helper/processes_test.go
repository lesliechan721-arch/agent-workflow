package main

import (
	"errors"
	"reflect"
	"testing"
)

func TestCollectProcessTableRecoversFromPIDReuseAfterSnapshot(t *testing.T) {
	// Simulate Windows PspCidTable PID reuse:
	// - Snapshot 1 misses exited worker PID 200.
	// - Before post-snapshot check, a newly spawned unrelated process reuses PID 200.
	// - Snapshot 2 captures PID 200 with its new creation time so the caller can prove
	//   the original worker exited via (pid, started) comparison.
	snapshots := [][]processRow{
		{{PID: 100, PPID: 1}},
		{{PID: 100, PPID: 1}, {PID: 200, PPID: 4}},
	}
	snapshotCalls := 0
	inspected := map[uint32]observedProcess{
		100: {State: processStateLive, Started: "638396640001000000"},
		200: {State: processStateLive, Started: "638396640009999990"},
	}
	rows, err := collectProcessTable([]uint32{100, 200}, processObserver{
		snapshot: func() ([]processRow, error) {
			idx := snapshotCalls
			snapshotCalls++
			return snapshots[idx], nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			return inspected[pid], nil
		},
	})
	if err != nil {
		t.Fatalf("expected snapshot retry to resolve PID reuse, got err: %v", err)
	}
	if snapshotCalls != 2 {
		t.Fatalf("snapshot calls = %d, want 2", snapshotCalls)
	}
	want := []processRow{
		{PID: 100, PPID: 1, Started: "638396640001000000"},
		{PID: 200, PPID: 4, Started: "638396640009999990"},
	}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %#v, want %#v", rows, want)
	}
}

func TestCollectProcessTableRecoversWhenReusedPIDExitsBeforeRetry(t *testing.T) {
	// Snapshot 1 misses exited PID 200; inspect 1 sees a transient process at PID 200;
	// by snapshot 2 that transient process has already exited.
	snapshotCalls := 0
	inspect200Calls := 0
	rows, err := collectProcessTable([]uint32{100, 200}, processObserver{
		snapshot: func() ([]processRow, error) {
			snapshotCalls++
			return []processRow{{PID: 100, PPID: 1}}, nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			if pid == 100 {
				return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
			}
			inspect200Calls++
			if inspect200Calls == 1 {
				return observedProcess{State: processStateLive, Started: "638396640009999990"}, nil
			}
			return observedProcess{State: processStateExited}, nil
		},
	})
	if err != nil {
		t.Fatalf("expected recovery after transient reused PID exited, got err: %v", err)
	}
	if snapshotCalls != 2 {
		t.Fatalf("snapshot calls = %d, want 2", snapshotCalls)
	}
	want := []processRow{{PID: 100, PPID: 1, Started: "638396640001000000"}}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %#v, want %#v", rows, want)
	}
}

func TestCollectProcessTableChecksRequiredPIDsBeforeUnrelatedRows(t *testing.T) {
	// When an absent required PID races with the snapshot, retry immediately
	// without scanning unrelated OS processes in the doomed snapshot.
	snapshotCalls := 0
	unrelatedInspects := 0
	rows, err := collectProcessTable([]uint32{100, 200}, processObserver{
		snapshot: func() ([]processRow, error) {
			snapshotCalls++
			if snapshotCalls == 1 {
				return []processRow{{PID: 100, PPID: 1}, {PID: 301, PPID: 1}, {PID: 302, PPID: 1}}, nil
			}
			return []processRow{{PID: 100, PPID: 1}, {PID: 200, PPID: 4}, {PID: 301, PPID: 1}}, nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			if pid >= 300 {
				unrelatedInspects++
			}
			return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
		},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if unrelatedInspects != 1 {
		t.Fatalf("unrelated inspects = %d, want 1 (must not scan unrelated rows before retrying stale snapshot)", unrelatedInspects)
	}
	if len(rows) != 3 {
		t.Fatalf("rows len = %d, want 3", len(rows))
	}
}

func TestCollectProcessTableRejectsPersistentMissingRequiredPID(t *testing.T) {
	snapshotCalls := 0
	_, err := collectProcessTable([]uint32{100, 200}, processObserver{
		snapshot: func() ([]processRow, error) {
			snapshotCalls++
			return []processRow{{PID: 100, PPID: 1}}, nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
		},
	})
	if err == nil {
		t.Fatal("expected persistent missing required PID to fail closed")
	}
	if got := operationErrorCategory(err); got != "snapshotMissingRequired" {
		t.Fatalf("category = %q, want snapshotMissingRequired", got)
	}
	if snapshotCalls < 2 {
		t.Fatalf("expected bounded snapshot retries before failing, got %d attempt(s)", snapshotCalls)
	}
}

func TestCollectProcessTableRetriesDuplicateSnapshotPIDAndFailsIfPersistent(t *testing.T) {
	calls := 0
	rows, err := collectProcessTable([]uint32{100}, processObserver{
		snapshot: func() ([]processRow, error) {
			calls++
			if calls == 1 {
				return []processRow{{PID: 100, PPID: 1}, {PID: 100, PPID: 1}}, nil
			}
			return []processRow{{PID: 100, PPID: 1}}, nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
		},
	})
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected recovery from duplicate snapshot PID, got rows=%#v err=%v", rows, err)
	}
	_, err = collectProcessTable([]uint32{100}, processObserver{
		snapshot: func() ([]processRow, error) {
			return []processRow{{PID: 100, PPID: 1}, {PID: 100, PPID: 1}}, nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
		},
	})
	if got := operationErrorCategory(err); got != "snapshotDuplicatePid" {
		t.Fatalf("category = %q, want snapshotDuplicatePid", got)
	}
}

func TestCollectProcessTableFailsClosedOnAccessDeniedRequiredPIDButSkipsUnrelated(t *testing.T) {
	errDenied := errors.New("access denied")
	isDenied := func(err error) bool { return errors.Is(err, errDenied) }

	// Unrelated protected PID in snapshot is skipped; required PIDs succeed.
	rows, err := collectProcessTable([]uint32{100}, processObserver{
		snapshot: func() ([]processRow, error) {
			return []processRow{{PID: 4, PPID: 0}, {PID: 100, PPID: 1}}, nil
		},
		inspect: func(pid uint32, allowLimited bool) (observedProcess, error) {
			if pid == 4 {
				if allowLimited {
					t.Fatal("non-required PID must not invoke limited fallback")
				}
				return observedProcess{}, errDenied
			}
			return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
		},
		isDenied: isDenied,
	})
	if err != nil || len(rows) != 1 || rows[0].PID != 100 {
		t.Fatalf("unrelated accessDenied must be skipped, got rows=%#v err=%v", rows, err)
	}

	// Required PID in snapshot that remains unreadable fails closed immediately with accessDenied.
	snapshotCalls := 0
	_, err = collectProcessTable([]uint32{100, 200}, processObserver{
		snapshot: func() ([]processRow, error) {
			snapshotCalls++
			return []processRow{{PID: 100, PPID: 1}, {PID: 200, PPID: 4}}, nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			if pid == 200 {
				return observedProcess{}, errDenied
			}
			return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
		},
		isDenied: isDenied,
	})
	if got := operationErrorCategory(err); got != "accessDenied" {
		t.Fatalf("category = %q, want accessDenied", got)
	}
	if snapshotCalls != 1 {
		t.Fatalf("expected immediate fail-closed for unreadable present required PID, got %d snapshots", snapshotCalls)
	}
}

func TestCollectProcessTableClearsPPIDOnLimitedFallbackAndRestrictsToRequired(t *testing.T) {
	// Snapshot captured an old child PID 200 with PPID=100; before inspection,
	// PID 200 exited and was reused by a foreign process that denies SYNCHRONIZE
	// but permits limited query. Its returned row must clear PPID to 0 so callers
	// never adopt the reused foreign process via the stale snapshot PPID=100.
	errDenied := errors.New("access denied")
	isDenied := func(err error) bool { return errors.Is(err, errDenied) }
	rows, err := collectProcessTable([]uint32{100, 200}, processObserver{
		snapshot: func() ([]processRow, error) {
			return []processRow{
				{PID: 100, PPID: 1},
				{PID: 200, PPID: 100},
				{PID: 300, PPID: 100},
			}, nil
		},
		inspect: func(pid uint32, allowLimited bool) (observedProcess, error) {
			if pid == 100 {
				return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
			}
			if pid == 200 {
				if !allowLimited {
					t.Fatal("required PID should allow limited fallback")
				}
				return inspectWithLimitedFallback(
					func() (observedProcess, error) { return observedProcess{}, errDenied },
					func() (observedProcess, error) {
						return observedProcess{State: processStateLive, Started: "638396640009999990"}, nil
					},
					isDenied,
				)
			}
			if allowLimited {
				t.Fatalf("non-required PID %d must not allow limited fallback", pid)
			}
			return observedProcess{}, errDenied
		},
		isDenied: isDenied,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []processRow{
		{PID: 100, PPID: 1, Started: "638396640001000000"},
		{PID: 200, PPID: 0, Started: "638396640009999990"},
	}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %#v, want %#v (limited fallback row must clear stale PPID)", rows, want)
	}
}

func TestCollectProcessTableRecoversFromTransientSnapshotError(t *testing.T) {
	calls := 0
	rows, err := collectProcessTable([]uint32{100}, processObserver{
		snapshot: func() ([]processRow, error) {
			calls++
			if calls == 1 {
				return nil, errors.New("transient snapshot error")
			}
			return []processRow{{PID: 100, PPID: 1}}, nil
		},
		inspect: func(pid uint32, _ bool) (observedProcess, error) {
			return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil
		},
	})
	if err != nil || len(rows) != 1 || calls != 2 {
		t.Fatalf("expected transient snapshot error to recover, got calls=%d rows=%#v err=%v", calls, rows, err)
	}
}

func TestResolveProcessIdentity(t *testing.T) {
	const pid, started = 200, "638396640001000000"
	denied := errors.New("access denied")
	failed := errors.New("observation failed")
	limited := &processRow{PID: pid, PPID: 0, Started: started}
	full := &processRow{PID: pid, PPID: 100, Started: started}
	for _, tc := range []struct {
		name        string
		missing     bool
		openErr     error
		limitedErr  error
		creationErr error
		ownerErr    error
		sidErr      error
		waitErr     error
		exited      bool
		foreign     bool
		retry       bool
		want        *processRow
		category    string
	}{
		{name: "missing or already exited", missing: true},
		{name: "open failed", openErr: failed, category: "inspectFailed"},
		{name: "limited live", openErr: denied, want: limited},
		{name: "limited exited", openErr: denied, exited: true},
		{name: "limited denied", openErr: denied, limitedErr: denied, category: "accessDenied"},
		{name: "limited failed", openErr: denied, limitedErr: failed, category: "inspectFailed"},
		{name: "exited during creation query", creationErr: failed, exited: true},
		{name: "creation denied", creationErr: denied, category: "inspectFailed"},
		{name: "creation and owner denied", creationErr: denied, ownerErr: denied, category: "inspectFailed"},
		{name: "exited during owner query", ownerErr: denied, exited: true},
		{name: "owner denied", ownerErr: denied, want: limited},
		{name: "owner failed", ownerErr: failed, category: "inspectFailed"},
		{name: "owner denied and exit unknown", ownerErr: denied, waitErr: failed, category: "inspectFailed"},
		{name: "foreign owner", foreign: true},
		{name: "current SID unavailable", sidErr: denied, category: "inspectFailed"},
		{name: "same owner", want: full},
		{name: "same owner after snapshot retry", retry: true, want: full},
		{name: "exited during snapshot", exited: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			query := func(value string, err error) func() (string, error) {
				if err != nil {
					value = ""
				}
				return func() (string, error) { return value, err }
			}
			owner := "S-1-5-21-1001"
			if tc.foreign {
				owner = "S-1-5-21-1002"
			}
			retry := tc.retry
			row, err := resolveProcessIdentity(pid, identityObserver{
				open: func(uint32) (*identityHandle, error) {
					if tc.missing || tc.openErr != nil {
						return nil, tc.openErr
					}
					return &identityHandle{
						close:    func() {},
						creation: query(started, tc.creationErr),
						owner:    query(owner, tc.ownerErr),
						isExited: func() (bool, error) { return tc.exited, tc.waitErr },
					}, nil
				},
				limited: func(uint32) (observedProcess, error) {
					if tc.exited || tc.limitedErr != nil {
						return observedProcess{State: processStateExited}, tc.limitedErr
					}
					return observedProcess{State: processStateLive, Started: started}, nil
				},
				currentSID: query("S-1-5-21-1001", tc.sidErr),
				snapshot: func() ([]processRow, error) {
					if retry {
						retry = false
						return []processRow{{PID: 100, PPID: 1}}, nil
					}
					return []processRow{{PID: pid, PPID: 100}}, nil
				},
				isDenied: func(err error) bool { return errors.Is(err, denied) },
			})
			category := ""
			if err != nil {
				category = operationErrorCategory(err)
			}
			if !reflect.DeepEqual(row, tc.want) || category != tc.category {
				t.Fatalf("identity = (%#v, %q), want (%#v, %q)", row, category, tc.want, tc.category)
			}
		})
	}
}

func TestFindLiveProcessRowRetriesTransientSnapshotMissAndDuplicatePID(t *testing.T) {
	calls := 0
	row, err := findLiveProcessRow(200, "638396640001000000", func() ([]processRow, error) {
		calls++
		if calls == 1 {
			return []processRow{{PID: 100, PPID: 1}}, nil
		}
		return []processRow{{PID: 100, PPID: 1}, {PID: 200, PPID: 100}}, nil
	}, func() (bool, error) {
		return false, nil
	})
	if err != nil || row == nil || row.PID != 200 || row.PPID != 100 || calls != 2 {
		t.Fatalf("expected snapshot retry to find live process row, got row=%#v err=%v calls=%d", row, err, calls)
	}

	// Duplicate PID in snapshot (stale zombie entry preceding new child) retries and returns clean PPID.
	dupCalls := 0
	row, err = findLiveProcessRow(200, "638396640001000000", func() ([]processRow, error) {
		dupCalls++
		if dupCalls == 1 {
			return []processRow{
				{PID: 100, PPID: 1},
				{PID: 200, PPID: 999},
				{PID: 200, PPID: 100},
			}, nil
		}
		return []processRow{{PID: 100, PPID: 1}, {PID: 200, PPID: 100}}, nil
	}, func() (bool, error) {
		return false, nil
	})
	if err != nil || row == nil || row.PPID != 100 || dupCalls != 2 {
		t.Fatalf("expected duplicate PID to retry and return PPID=100, got row=%#v err=%v calls=%d", row, err, dupCalls)
	}

	// Persistent duplicate PID fails closed with snapshotDuplicatePid.
	_, err = findLiveProcessRow(200, "638396640001000000", func() ([]processRow, error) {
		return []processRow{{PID: 200, PPID: 999}, {PID: 200, PPID: 100}}, nil
	}, func() (bool, error) {
		return false, nil
	})
	if got := operationErrorCategory(err); got != "snapshotDuplicatePid" {
		t.Fatalf("persistent duplicate PID category = %q, want snapshotDuplicatePid", got)
	}

	// An exited process returns (nil, nil) without failing.
	exitedRow, err := findLiveProcessRow(200, "638396640001000000", func() ([]processRow, error) {
		return []processRow{{PID: 100, PPID: 1}}, nil
	}, func() (bool, error) {
		return true, nil
	})
	if err != nil || exitedRow != nil {
		t.Fatalf("expected exited process to return (nil, nil), got row=%#v err=%v", exitedRow, err)
	}
}

func TestOperationErrorCategoryAllowlistNeverLeaksRawText(t *testing.T) {
	if got := operationErrorCategory(errors.New(`C:\Users\secret\path S-1-5-21-99`)); got != "operationFailed" {
		t.Fatalf("raw error category = %q, want operationFailed", got)
	}
	if got := operationErrorCategory(wrapOperationError("arbitraryPrivateToken", errors.New("raw"))); got != "operationFailed" {
		t.Fatalf("unlisted category = %q, want operationFailed", got)
	}
	if got := operationErrorCategory(wrapOperationError("accessDenied", errors.New("raw"))); got != "accessDenied" {
		t.Fatalf("allowlisted category = %q, want accessDenied", got)
	}
}

func TestInspectWithLimitedFallbackAndFailClosed(t *testing.T) {
	errDenied := errors.New("access denied")
	errOther := errors.New("other error")
	isDenied := func(err error) bool { return errors.Is(err, errDenied) }

	// Primary succeeds -> Limited remains false and limited fallback is not invoked.
	limitedCalls := 0
	obs, err := inspectWithLimitedFallback(
		func() (observedProcess, error) { return observedProcess{State: processStateLive, Started: "638396640001000000"}, nil },
		func() (observedProcess, error) { limitedCalls++; return observedProcess{}, nil },
		isDenied,
	)
	if err != nil || limitedCalls != 0 || obs.Limited {
		t.Fatalf("primary success = (%#v, %v, calls=%d)", obs, err, limitedCalls)
	}

	// Primary denied -> limited query succeeds with Limited=true and new creation time.
	limitedCalls = 0
	obs, err = inspectWithLimitedFallback(
		func() (observedProcess, error) { return observedProcess{}, errDenied },
		func() (observedProcess, error) {
			limitedCalls++
			return observedProcess{State: processStateLive, Started: "638396640009999990"}, nil
		},
		isDenied,
	)
	if err != nil || limitedCalls != 1 || obs.State != processStateLive || obs.Started != "638396640009999990" || !obs.Limited {
		t.Fatalf("limited fallback = (%#v, %v, calls=%d)", obs, err, limitedCalls)
	}

	// Both primary and limited denied -> still fails closed with accessDenied.
	_, err = inspectWithLimitedFallback(
		func() (observedProcess, error) { return observedProcess{}, errDenied },
		func() (observedProcess, error) { return observedProcess{}, errDenied },
		isDenied,
	)
	if !errors.Is(err, errDenied) {
		t.Fatalf("expected accessDenied when limited also fails, got %v", err)
	}

	// Non-denied primary error does not invoke limited fallback.
	limitedCalls = 0
	_, err = inspectWithLimitedFallback(
		func() (observedProcess, error) { return observedProcess{}, errOther },
		func() (observedProcess, error) { limitedCalls++; return observedProcess{}, nil },
		isDenied,
	)
	if !errors.Is(err, errOther) || limitedCalls != 0 {
		t.Fatalf("non-denied error = (%v, limitedCalls=%d), want errOther with 0 limited calls", err, limitedCalls)
	}
}
