package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	sharingViolation = syscall.Errno(32) // ERROR_SHARING_VIOLATION
	driveRemote      = 4                 // DRIVE_REMOTE
)

var getDriveType = syscall.NewLazyDLL("kernel32.dll").NewProc("GetDriveTypeW")

// replaceFile puts tmp in path's place. Windows refuses while another program (a virus scanner, a
// backup, the search index) has either file open, mostly for a moment: it is tried again for a while,
// and tmp goes when that did not help.
func replaceFile(tmp, path string) error {
	for wait := 5 * time.Millisecond; ; wait *= 2 {
		err := os.Rename(tmp, path)
		if err == nil || wait > time.Second || !errors.Is(err, sharingViolation) && !errors.Is(err, syscall.ERROR_ACCESS_DENIED) {
			if err != nil {
				_ = os.Remove(tmp)
			}
			return err
		}
		time.Sleep(wait)
	}
}

// kitDirs are the folders whose access list this process has set, or tried to.
var kitDirs = struct {
	sync.Mutex
	done map[string]bool
}{done: map[string]bool{}}

// makeKitDir makes the folder that holds the plugin's files, open to this user, the system and the
// administrators alone from its first moment, as is all that is made in it. One that is there when the
// plugin starts is narrowed, with what it holds. The folders above stay as they are.
func makeKitDir(dir string) {
	kitDirs.Lock()
	defer kitDirs.Unlock()
	if _, err := os.Stat(dir); err == nil && kitDirs.done[dir] {
		return
	}
	_ = os.MkdirAll(filepath.Dir(dir), 0o700)
	err := makePrivate(dir)
	kitDirs.done[dir] = true
	if err != nil {
		_ = os.MkdirAll(dir, 0o700)
		state.NoteError(kitDirOpen + err.Error())
		return
	}
	state.ClearError(kitDirOpen)
}

// kitDirOpen begins the plugin's error when other users may be able to read its files.
const kitDirOpen = "data folder not closed to other users: "

func makePrivate(dir string) error {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	only, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return err
	}
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	attributes := windows.SecurityAttributes{SecurityDescriptor: only}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	if err := windows.CreateDirectory(name, &attributes); !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return err
	}
	list, _, err := only.DACL()
	if err != nil {
		return err
	}
	// A new DACL on a parent leaves explicit grants and protected children intact.
	// Visit only the plugin's data, leaving unrelated files in the cache alone.
	var failures []error
	protect := func(path string, folder bool) bool {
		if err := protectExisting(path, folder, list); err != nil {
			if !os.IsNotExist(err) {
				failures = append(failures, fmt.Errorf("%s: %w", path, err))
			}
			return false
		}
		return true
	}
	document := func(path string) {
		for _, suffix := range []string{"", changesSuffix, ".tmp", changesSuffix + ".tmp"} {
			protect(path+suffix, false)
		}
	}
	if protect(dir, true) {
		document(filepath.Join(dir, "state.json"))
		usage := filepath.Join(dir, "usage")
		if protect(usage, true) {
			document(filepath.Join(usage, "sessions.json"))
			entries, err := os.ReadDir(usage)
			if err != nil {
				failures = append(failures, err)
			}
			for _, entry := range entries {
				if _, err := time.Parse("2006-01.jsonl", entry.Name()); err == nil {
					protect(filepath.Join(usage, entry.Name()), false)
				}
			}
		}
	}
	return errors.Join(failures...)
}

// Work on the opened object. A junction or symbolic link must never redirect an ACL change.
func protectExisting(path string, folder bool, list *windows.ACL) error {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	h, err := windows.CreateFile(name, windows.WRITE_DAC|windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		(info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != folder || (!folder && info.NumberOfLinks > 1) {
		return errors.New("unexpected link or file type")
	}
	return windows.SetSecurityInfo(h, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, list, nil)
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
