package main

import "errors"

const processTableMaxAttempts = 4

type processRow struct {
	PID     uint32  `json:"pid"`
	PPID    uint32  `json:"ppid"`
	PGID    *uint32 `json:"pgid"`
	Started string  `json:"started"`
}

type observedProcessState uint8

const (
	processStateExited observedProcessState = iota
	processStateLive
)

type observedProcess struct {
	State   observedProcessState
	Started string
	// Limited indicates the observation used PROCESS_QUERY_LIMITED_INFORMATION
	// without SYNCHRONIZE. Callers must not trust a snapshot PPID for ownership
	// expansion when Limited is true.
	Limited bool
}

type processObserver struct {
	snapshot func() ([]processRow, error)
	inspect  func(pid uint32, allowLimited bool) (observedProcess, error)
	isDenied func(error) bool
}

func classifyInspectError(err error, isDenied func(error) bool) error {
	var opErr *operationError
	if errors.As(err, &opErr) {
		return err
	}
	if isDenied != nil && isDenied(err) {
		return wrapOperationError("accessDenied", err)
	}
	return wrapOperationError("inspectFailed", err)
}

func inspectWithLimitedFallback(
	primary func() (observedProcess, error),
	limited func() (observedProcess, error),
	isDenied func(error) bool,
) (observedProcess, error) {
	obs, err := primary()
	if err == nil || isDenied == nil || !isDenied(err) {
		return obs, err
	}
	fallback, err := limited()
	if err != nil {
		return observedProcess{}, err
	}
	if fallback.State == processStateLive {
		fallback.Limited = true
	}
	return fallback, nil
}

func collectProcessTable(requiredPIDs []uint32, observer processObserver) ([]processRow, error) {
	requiredOrder := make([]uint32, 0, len(requiredPIDs))
	required := make(map[uint32]bool, len(requiredPIDs))
	for _, pid := range requiredPIDs {
		if !required[pid] {
			required[pid] = true
			requiredOrder = append(requiredOrder, pid)
		}
	}

	var lastErr error
	for attempt := 0; attempt < processTableMaxAttempts; attempt++ {
		rows, err := observer.snapshot()
		if err != nil {
			lastErr = wrapOperationError("snapshotFailed", err)
			continue
		}
		present := make(map[uint32]bool, len(rows))
		duplicate := false
		for _, row := range rows {
			if present[row.PID] {
				duplicate = true
				break
			}
			present[row.PID] = true
		}
		if duplicate {
			lastErr = wrapOperationError("snapshotDuplicatePid", errors.New("duplicate process identifier in snapshot"))
			continue
		}
		// Verify absent required PIDs immediately after snapshot capture so any
		// snapshot-to-OpenProcess PID reuse retries without scanning all processes.
		retry := false
		for _, pid := range requiredOrder {
			if present[pid] {
				continue
			}
			obs, err := observer.inspect(pid, true)
			if err != nil {
				lastErr = classifyInspectError(err, observer.isDenied)
				retry = true
				break
			}
			if obs.State == processStateLive {
				lastErr = wrapOperationError("snapshotMissingRequired", errors.New("required process missing from snapshot"))
				retry = true
				break
			}
		}
		if retry {
			continue
		}
		// Inspect present required PIDs while the snapshot is freshest and fail
		// closed immediately if a required PID remains unreadable.
		requiredObserved := make(map[uint32]observedProcess, len(requiredOrder))
		for _, pid := range requiredOrder {
			if !present[pid] {
				continue
			}
			obs, err := observer.inspect(pid, true)
			if err != nil {
				return nil, classifyInspectError(err, observer.isDenied)
			}
			requiredObserved[pid] = obs
		}
		result := make([]processRow, 0, len(rows))
		for _, row := range rows {
			var obs observedProcess
			if cached, ok := requiredObserved[row.PID]; ok {
				obs = cached
			} else {
				var err error
				// Non-required PIDs never use the limited fallback; inaccessible foreign
				// processes are simply omitted without attaching stale snapshot PPIDs.
				obs, err = observer.inspect(row.PID, false)
				if err != nil {
					continue
				}
			}
			if obs.State == processStateLive {
				if obs.Limited {
					// A limited-fallback handle proves (pid, started) for liveness/PID-reuse
					// checks, but must never inherit an unverified snapshot PPID for
					// descendant ancestry expansion.
					row.PPID = 0
				}
				row.Started = obs.Started
				result = append(result, row)
			}
		}
		return result, nil
	}
	return nil, lastErr
}

type identityHandle struct {
	close    func()
	creation func() (string, error)
	owner    func() (string, error)
	isExited func() (bool, error)
}

type identityObserver struct {
	open       func(uint32) (*identityHandle, error)
	limited    func(uint32) (observedProcess, error)
	currentSID func() (string, error)
	snapshot   func() ([]processRow, error)
	isDenied   func(error) bool
}

func resolveProcessIdentity(pid uint32, observer identityObserver) (*processRow, error) {
	handle, err := observer.open(pid)
	if err != nil {
		if observer.isDenied == nil || !observer.isDenied(err) {
			return nil, wrapOperationError("inspectFailed", err)
		}
		obs, err := observer.limited(pid)
		if err != nil {
			return nil, classifyInspectError(err, observer.isDenied)
		}
		if obs.State == processStateExited {
			return nil, nil
		}
		// Without a verified owner, report liveness but never snapshot ancestry.
		return &processRow{PID: pid, PPID: 0, Started: obs.Started}, nil
	}
	if handle == nil {
		return nil, nil
	}
	defer handle.close()
	started, err := handle.creation()
	if err != nil {
		if exited, waitErr := handle.isExited(); waitErr == nil && exited {
			return nil, nil
		}
		return nil, wrapOperationError("inspectFailed", err)
	}
	owner, err := handle.owner()
	if err != nil {
		exited, waitErr := handle.isExited()
		if waitErr != nil {
			return nil, wrapOperationError("inspectFailed", waitErr)
		}
		if exited {
			return nil, nil
		}
		if observer.isDenied != nil && observer.isDenied(err) {
			return &processRow{PID: pid, PPID: 0, Started: started}, nil
		}
		return nil, wrapOperationError("inspectFailed", err)
	}
	current, err := observer.currentSID()
	if err != nil {
		return nil, wrapOperationError("inspectFailed", err)
	}
	if owner != current {
		return nil, nil
	}
	return findLiveProcessRow(pid, started, observer.snapshot, handle.isExited)
}

func findLiveProcessRow(pid uint32, started string, snapshot func() ([]processRow, error), isExited func() (bool, error)) (*processRow, error) {
	var lastErr error
	for attempt := 0; attempt < processTableMaxAttempts; attempt++ {
		rows, err := snapshot()
		if err != nil {
			lastErr = wrapOperationError("snapshotFailed", err)
			continue
		}
		exited, err := isExited()
		if err != nil {
			return nil, wrapOperationError("inspectFailed", err)
		}
		if exited {
			return nil, nil
		}
		var matched *processRow
		matches := 0
		for i := range rows {
			if rows[i].PID == pid {
				matches++
				if matches == 1 {
					candidate := rows[i]
					candidate.Started = started
					matched = &candidate
				}
			}
		}
		if matches > 1 {
			lastErr = wrapOperationError("snapshotDuplicatePid", errors.New("duplicate process identifier in snapshot"))
			continue
		}
		if matched != nil {
			return matched, nil
		}
		lastErr = wrapOperationError("snapshotMissingRequired", errors.New("live process missing from snapshot"))
	}
	return nil, lastErr
}
