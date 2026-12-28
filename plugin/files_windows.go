package main

import (
	"errors"
	"os"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	sharingViolation = syscall.Errno(32) // ERROR_SHARING_VIOLATION
	driveRemote      = 4                 // DRIVE_REMOTE
)

var getDriveType = syscall.NewLazyDLL("kernel32.dll").NewProc("GetDriveTypeW")

// replaceFile puts tmp in path's place. Windows refuses while another program (a virus scanner, a
// backup, the search index) has either file open, mostly for a moment: it is tried again for a while.
func replaceFile(tmp, path string) error {
	for wait := 5 * time.Millisecond; ; wait *= 2 {
		err := os.Rename(tmp, path)
		if err == nil || wait > time.Second || !errors.Is(err, sharingViolation) && !errors.Is(err, syscall.ERROR_ACCESS_DENIED) {
			return err
		}
		time.Sleep(wait)
	}
}

// cutBack shortens a file open for appending: by its name, as Windows gives such a handle no right to.
func cutBack(f *os.File, size int64) error { return os.Truncate(f.Name(), size) }

// onThisMachine tells whether a folder, as cleanPath names it, may be looked up here: one on a drive
// of this computer, not on a share, nor on a drive letter that stands for one.
func onThisMachine(folder string) bool {
	if len(folder) < 3 || folder[1] != ':' || strings.ContainsRune(folder, 0) {
		return false
	}
	root, err := syscall.UTF16PtrFromString(folder[:2] + `\`)
	if err != nil {
		return false
	}
	kind, _, _ := getDriveType.Call(uintptr(unsafe.Pointer(root)))
	return kind != driveRemote
}
