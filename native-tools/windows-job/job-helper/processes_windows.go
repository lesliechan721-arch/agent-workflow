package main

import (
	"errors"
	"syscall"
	"unsafe"
)

const (
	processQueryLimitedInformation = 0x1000
	stillActiveExitCode            = 259
)

func isAccessDeniedError(err error) bool {
	return errors.Is(err, syscall.ERROR_ACCESS_DENIED)
}

func processSnapshot() ([]processRow, error) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer syscall.CloseHandle(snapshot)
	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	rows := make([]processRow, 0)
	err = syscall.Process32First(snapshot, &entry)
	for err == nil {
		if entry.ProcessID != 0 {
			rows = append(rows, processRow{PID: entry.ProcessID, PPID: entry.ParentProcessID})
		}
		err = syscall.Process32Next(snapshot, &entry)
	}
	if !errors.Is(err, syscall.ERROR_NO_MORE_FILES) {
		return nil, err
	}
	return rows, nil
}

func openObservedProcess(pid, extraAccess uint32) (syscall.Handle, error) {
	handle, err := syscall.OpenProcess(processQueryLimitedInformation|syscall.SYNCHRONIZE|extraAccess, false, pid)
	// OpenProcess documents INVALID_PARAMETER for a nonexistent PID. Access
	// denied is not exit evidence, including protected processes in a snapshot.
	if errors.Is(err, syscall.Errno(87)) { // ERROR_INVALID_PARAMETER
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	exited, err := waitStatus(handle)
	if err != nil || exited {
		syscall.CloseHandle(handle)
		return 0, err
	}
	return handle, nil
}

func processCreation(handle syscall.Handle, cimPrecision bool) (string, error) {
	var creation, exit, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		return "", err
	}
	return filetimeTicks(creation.LowDateTime, creation.HighDateTime, cimPrecision)
}

func processOwner(handle syscall.Handle) (string, error) {
	var token syscall.Token
	if err := syscall.OpenProcessToken(handle, syscall.TOKEN_QUERY, &token); err != nil {
		return "", err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	return user.User.Sid.String()
}

func inspectProcessPrimary(pid uint32, cimPrecision bool) (observedProcess, error) {
	handle, err := openObservedProcess(pid, 0)
	if err != nil {
		return observedProcess{}, err
	}
	if handle == 0 {
		return observedProcess{State: processStateExited}, nil
	}
	defer syscall.CloseHandle(handle)
	started, err := processCreation(handle, cimPrecision)
	if err != nil {
		return observedProcess{}, err
	}
	exited, err := waitStatus(handle)
	if err != nil {
		return observedProcess{}, err
	}
	if exited {
		return observedProcess{State: processStateExited}, nil
	}
	return observedProcess{State: processStateLive, Started: started}, nil
}

func inspectProcessLimited(pid uint32, cimPrecision bool) (observedProcess, error) {
	// Some SYSTEM or protected processes deny SYNCHRONIZE while still permitting
	// PROCESS_QUERY_LIMITED_INFORMATION. Returning their creation time lets callers
	// prove PID reuse via (pid, started) without weakening fail-closed denial when
	// even limited inspection is denied.
	handle, err := syscall.OpenProcess(processQueryLimitedInformation, false, pid)
	if errors.Is(err, syscall.Errno(87)) { // ERROR_INVALID_PARAMETER
		return observedProcess{State: processStateExited}, nil
	}
	if err != nil {
		return observedProcess{}, err
	}
	defer syscall.CloseHandle(handle)
	var exitCode uint32
	if err := syscall.GetExitCodeProcess(handle, &exitCode); err != nil {
		return observedProcess{}, err
	}
	if exitCode != stillActiveExitCode {
		return observedProcess{State: processStateExited}, nil
	}
	started, err := processCreation(handle, cimPrecision)
	if err != nil {
		return observedProcess{}, err
	}
	if err := syscall.GetExitCodeProcess(handle, &exitCode); err != nil {
		return observedProcess{}, err
	}
	if exitCode != stillActiveExitCode {
		return observedProcess{State: processStateExited}, nil
	}
	return observedProcess{State: processStateLive, Started: started}, nil
}

func inspectProcess(pid uint32, cimPrecision, allowLimited bool) (observedProcess, error) {
	if !allowLimited {
		return inspectProcessPrimary(pid, cimPrecision)
	}
	return inspectWithLimitedFallback(
		func() (observedProcess, error) { return inspectProcessPrimary(pid, cimPrecision) },
		func() (observedProcess, error) { return inspectProcessLimited(pid, cimPrecision) },
		isAccessDeniedError,
	)
}

func processTable(requiredPIDs []uint32) ([]processRow, error) {
	return collectProcessTable(requiredPIDs, processObserver{
		snapshot: processSnapshot,
		inspect:  func(pid uint32, allowLimited bool) (observedProcess, error) { return inspectProcess(pid, true, allowLimited) },
		isDenied: isAccessDeniedError,
	})
}

func processStart(pid uint32) (any, error) {
	obs, err := inspectProcess(pid, false, true)
	if err != nil {
		return nil, classifyInspectError(err, isAccessDeniedError)
	}
	if obs.State != processStateLive {
		return nil, nil
	}
	return obs.Started, nil
}

func processIdentity(pid uint32) (*processRow, error) {
	return resolveProcessIdentity(pid, identityObserver{
		open: func(pid uint32) (*identityHandle, error) {
			handle, err := openObservedProcess(pid, 0)
			if err != nil || handle == 0 {
				return nil, err
			}
			return &identityHandle{
				close:    func() { syscall.CloseHandle(handle) },
				creation: func() (string, error) { return processCreation(handle, true) },
				owner:    func() (string, error) { return processOwner(handle) },
				isExited: func() (bool, error) { return waitStatus(handle) },
			}, nil
		},
		limited:    func(pid uint32) (observedProcess, error) { return inspectProcessLimited(pid, true) },
		currentSID: currentUserSID,
		snapshot:   processSnapshot,
		isDenied:   isAccessDeniedError,
	})
}

func processStop(pid uint32, started, sid string) (bool, error) {
	if err := verifyCurrentSID(sid); err != nil {
		return false, err
	}
	handle, err := openObservedProcess(pid, syscall.PROCESS_TERMINATE)
	if err != nil || handle == 0 {
		return false, err
	}
	defer syscall.CloseHandle(handle)
	actual, err := processCreation(handle, true)
	if err != nil {
		return false, err
	}
	if actual != started {
		return false, nil
	}
	owner, err := processOwner(handle)
	if err != nil {
		return false, err
	}
	if owner != sid {
		return false, errors.New("process owner does not match")
	}
	// The retained handle binds both identity checks and termination to the
	// same kernel process object even if its numeric PID is subsequently reused.
	if err := syscall.TerminateProcess(handle, 1); err != nil {
		return false, err
	}
	status, err := syscall.WaitForSingleObject(handle, 5000)
	if err != nil {
		return false, err
	}
	if status != syscall.WAIT_OBJECT_0 {
		return false, errors.New("process termination did not complete")
	}
	return true, nil
}
