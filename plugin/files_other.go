//go:build !windows

package main

import (
	"os"
	"strings"
)

// replaceFile puts tmp in path's place.
func replaceFile(tmp, path string) error { return os.Rename(tmp, path) }

// cutBack shortens a file open for appending.
func cutBack(f *os.File, size int64) error { return f.Truncate(size) }

// onThisMachine tells whether a folder, as cleanPath names it, may be looked up here: not another
// system's path, nor a share, which a lookup would reach over the network.
func onThisMachine(folder string) bool {
	return strings.HasPrefix(folder, "/") && !strings.HasPrefix(folder, "//")
}
