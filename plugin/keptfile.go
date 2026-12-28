package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/tidwall/gjson"
)

// keptFile keeps on disk a JSON document the plugin holds in memory: whole in its own file and, in
// a changes file beside it, what changed since, so a save writes what changed however much the
// document holds (docs/adr/0019). No other code of the plugin opens either file.
//
// The changes file's first line names the whole file it follows, and each line after it is a JSON
// merge patch (RFC 7396). The next save folds it back, by writing the document whole, once it would
// reach the size of its file, once that file is wholeFor old, on a normal stop, and after a start
// that found one.
type keptFile struct {
	path func() string

	mu    sync.Mutex
	saved string      // the document as the two files hold it
	whole os.FileInfo // its own file as it was left; nil when the next save writes it whole
	added int64       // how long the changes file is, 0 for none
}

const changesSuffix = ".changes"

// wholeFor bounds how long a record that ran out stays in the whole file, and how much an older
// plugin, which reads that file alone, misses after a crash.
const wholeFor = 24 * time.Hour

// followsLine is the first line of the changes that follow a whole file.
func followsLine(whole string) string {
	sum := sha256.Sum256([]byte(whole))
	return `{"follows":"` + hex.EncodeToString(sum[:]) + "\"}\n"
}

// load reads the document into v, and tells whether it found a changes file to fold back.
func (f *keptFile) load(v any) (found bool, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saved, f.whole, f.added = "", nil, 0
	path := f.path()
	body, errRead := os.ReadFile(path)
	if errRead != nil {
		return false, errRead
	}
	changes, errChanges := os.ReadFile(path + changesSuffix)
	if errChanges == nil {
		return true, json.Unmarshal(withChanges(body, changes), v)
	}
	if !errors.Is(errChanges, fs.ErrNotExist) {
		state.NoteError(filepath.Base(path) + changesSuffix + " unreadable: " + errChanges.Error())
		return true, json.Unmarshal(body, v)
	}
	if errDecode := json.Unmarshal(body, v); errDecode != nil {
		return false, errDecode
	}
	f.saved = string(body)
	f.whole = statFile(path)
	return false, nil
}

// save brings the files to body, a JSON object: with what changed, or whole when it is time to or
// fold asks. A save that fails leaves on disk what was there.
func (f *keptFile) save(body []byte, fold bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	path, doc := f.path(), string(body)
	if !f.asLeft() {
		return f.saveWhole(doc)
	}
	line := mergePatch(gjson.Parse(f.saved), gjson.Parse(doc))
	if line == "" && !(fold && f.added > 0) {
		return nil
	}
	line += "\n"
	if f.added == 0 {
		line = followsLine(f.saved) + line
	}
	if fold || f.added+int64(len(line)) >= f.whole.Size() || time.Since(f.whole.ModTime()) >= wholeFor {
		return f.saveWhole(doc)
	}
	var errWrite error
	if f.added == 0 {
		errWrite = writeAtomic(path+changesSuffix, []byte(line)) // in place of any that followed another file
	} else {
		errWrite = appendFile(path+changesSuffix, []byte(line), false)
	}
	switch {
	case errors.Is(errWrite, errUndone):
		f.whole = nil // its last line is torn, so nothing may follow it
		return errWrite
	case errWrite != nil:
		return errWrite
	}
	f.saved, f.added = doc, f.added+int64(len(line))
	return nil
}

func (f *keptFile) saveWhole(doc string) error {
	path := f.path()
	if errWrite := writeAtomic(path, []byte(doc)); errWrite != nil {
		return errWrite
	}
	f.saved, f.added = doc, 0
	f.whole = statFile(path)
	_ = os.Remove(path + changesSuffix) // one that stays follows the file before, so no start reads it
	return nil
}

// statFile is what a file is now, nil when it is not there. On Windows a FileInfo looks up which file
// it is of only when it is first compared, by then maybe another one of that name: it is compared here.
func statFile(path string) os.FileInfo {
	info, errStat := os.Stat(path)
	if errStat != nil {
		return nil
	}
	os.SameFile(info, info)
	return info
}

// asLeft tells whether both files are as this process left them: changes that follow a file
// someone deleted or replaced would be lost.
func (f *keptFile) asLeft() bool {
	if f.whole == nil {
		return false
	}
	now, errStat := os.Stat(f.path())
	if errStat != nil || !os.SameFile(now, f.whole) || now.Size() != f.whole.Size() || !now.ModTime().Equal(f.whole.ModTime()) {
		return false
	}
	if f.added == 0 {
		return true
	}
	changes, errStat := os.Stat(f.path() + changesSuffix)
	return errStat == nil && changes.Size() == f.added
}

// hasChanges tells whether there is a changes file to fold back.
func (f *keptFile) hasChanges() bool {
	_, errStat := os.Stat(f.path() + changesSuffix)
	return errStat == nil
}

// withChanges is a whole file with the changes that follow it, up to a line a crash tore. Changes
// that follow another file are older than this one, which then holds them already.
func withChanges(whole, changes []byte) []byte {
	lines, ok := bytes.CutPrefix(changes, []byte(followsLine(string(whole))))
	if !ok {
		return whole
	}
	doc, errDecode := decodeJSON(whole)
	if errDecode != nil {
		return whole
	}
	for line := range bytes.Lines(lines) {
		patch, errLine := decodeJSON(line)
		if errLine != nil || !bytes.HasSuffix(line, []byte("\n")) {
			break
		}
		doc = applyPatch(doc, patch)
	}
	merged, errMarshal := json.Marshal(doc)
	if errMarshal != nil {
		return whole
	}
	return merged
}

// decodeJSON keeps every number as it is written.
func decodeJSON(raw []byte) (v any, err error) {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	err = d.Decode(&v)
	return v, err
}

// applyPatch is RFC 7396's MergePatch.
func applyPatch(target, patch any) any {
	members, ok := patch.(map[string]any)
	if !ok {
		return patch
	}
	object, ok := target.(map[string]any)
	if !ok {
		object = map[string]any{}
	}
	for name, v := range members {
		if v == nil {
			delete(object, name)
		} else {
			object[name] = applyPatch(object[name], v)
		}
	}
	return object
}

// mergePatch is the RFC 7396 patch that turns the object was into now, "" when they are the same.
func mergePatch(was, now gjson.Result) string {
	before := map[string]gjson.Result{}
	was.ForEach(func(name, v gjson.Result) bool {
		before[name.Raw] = v
		return true
	})
	var b strings.Builder
	set := func(name, v string) {
		if b.Len() > 0 {
			b.WriteByte(',')
		}
		b.WriteString(name + ":" + v)
	}
	now.ForEach(func(name, v gjson.Result) bool {
		old, had := before[name.Raw]
		delete(before, name.Raw)
		switch {
		case had && old.Raw == v.Raw:
		case had && old.IsObject() && v.IsObject():
			if patch := mergePatch(old, v); patch != "" {
				set(name.Raw, patch)
			}
		default:
			set(name.Raw, v.Raw)
		}
		return true
	})
	for name := range before {
		set(name, "null")
	}
	if b.Len() == 0 {
		return ""
	}
	return "{" + b.String() + "}"
}
