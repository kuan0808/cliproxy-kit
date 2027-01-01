package main

import (
	"errors"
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

// kitDirs are the folders whose access list this process has set.
var kitDirs = struct {
	sync.Mutex
	done map[string]bool
}{done: map[string]bool{}}

const unusableDir = "\x00"

func makeKitDir(dir string) string {
	kitDirs.Lock()
	defer kitDirs.Unlock()
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		state.NoteError(kitDirOpen + err.Error())
		return unusableDir
	}
	attr, err := windows.GetFileAttributes(name)
	if err == nil {
		if attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || attr&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			delete(kitDirs.done, dir)
			state.NoteError(kitDirOpen + "unexpected link or file type")
			return unusableDir
		}
		if kitDirs.done[dir] {
			return dir
		}
	} else {
		delete(kitDirs.done, dir)
		if !os.IsNotExist(err) {
			state.NoteError(kitDirOpen + err.Error())
			return unusableDir
		}
	}
	_ = os.MkdirAll(filepath.Dir(dir), 0o700)
	if err := makePrivate(name); err != nil {
		state.NoteError(kitDirOpen + err.Error())
		attr, statErr := windows.GetFileAttributes(name)
		if statErr != nil || attr&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || attr&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			return unusableDir
		}
	} else {
		kitDirs.done[dir] = true
		state.ClearError(kitDirOpen)
	}
	return dir
}

// kitDirOpen begins the plugin's error when other users may be able to read its files.
const kitDirOpen = "data folder not closed to other users: "

func makePrivate(name *uint16) error {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	only, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + user.User.Sid.String() + ")")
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
	h, err := windows.CreateFile(name, windows.WRITE_DAC|windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES|windows.FILE_LIST_DIRECTORY,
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
		info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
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
