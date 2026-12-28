package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

// madeUp is a document of n made-up records, long enough that a small change to it is a line.
func madeUp(n int) map[string]any {
	doc := map[string]any{}
	for i := range n {
		doc[fmt.Sprintf("session-%03d", i)] = map[string]any{"title": fmt.Sprintf("Synthetic title %d", i), "at": float64(i)}
	}
	return doc
}

// store saves a document as the store loop does.
func store(t *testing.T, f *keptFile, doc map[string]any) {
	t.Helper()
	if err := f.save(mustJSON(t, doc), false); err != nil {
		t.Fatal(err)
	}
}

// started is what a process that starts now reads.
func started(t *testing.T, path string) (*keptFile, map[string]any) {
	t.Helper()
	f := &keptFile{path: func() string { return path }}
	var doc map[string]any
	if _, err := f.load(&doc); err != nil {
		t.Fatal(err)
	}
	return f, doc
}

func size(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return -1
	}
	return info.Size()
}

func copyJSON(t *testing.T, doc map[string]any) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(mustJSON(t, doc), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAKeptFileReadsBackWhatWasSaved(t *testing.T) {
	path := filepath.Join(t.TempDir(), "kept.json")
	f := &keptFile{path: func() string { return path }}
	doc := madeUp(50)
	store(t, f, doc)
	whole := size(path)
	for name, change := range map[string]func(){
		"a new record":              func() { doc["new"] = map[string]any{"title": "New", "place": map[string]any{"path": "/x"}} },
		"a changed field":           func() { doc["session-001"].(map[string]any)["title"] = "Renamed" },
		"a field cleared":           func() { delete(doc["session-002"].(map[string]any), "title") },
		"a record gone":             func() { delete(doc, "session-003") },
		"a record emptied":          func() { doc["session-004"] = map[string]any{} },
		"a field of another kind":   func() { doc["session-005"].(map[string]any)["title"] = []any{"a", map[string]any{"b": "c"}} },
		"an object for a plain one": func() { doc["session-006"].(map[string]any)["at"] = map[string]any{"from": "x"} },
		"names a path would split":  func() { doc[`a.b|"c"\d*#<é>`] = map[string]any{"x.y": "line\nbreak </script>"} },
		"a number past a float":     func() { doc["big"] = json.Number("9007199254740993") },
	} {
		change()
		store(t, f, doc)
		var got map[string]any
		if _, err := (&keptFile{path: f.path}).load(&got); err != nil || !reflect.DeepEqual(got, copyJSON(t, doc)) {
			t.Fatalf("%s: read back %v, %v", name, got, err)
		}
		if raw, _ := os.ReadFile(path + changesSuffix); name == "a number past a float" && !strings.Contains(string(raw), "9007199254740993") {
			t.Fatalf("the number was rounded: %s", raw)
		}
	}
	if size(path) != whole || size(path+changesSuffix) <= 0 {
		t.Fatalf("the changes were written whole: %d bytes, then %d", whole, size(path))
	}
	for _, file := range []string{path, path + changesSuffix} {
		if info, _ := os.Stat(file); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 { // the folder's own list decides there
			t.Errorf("%s has mode %v", filepath.Base(file), info.Mode().Perm())
		}
	}
	before := size(path + changesSuffix)
	store(t, f, doc)
	if size(path+changesSuffix) != before {
		t.Error("a save with nothing changed wrote")
	}
}

// A crash may leave the last line torn, or the changes file of the whole file before, which the
// next save was about to drop. An older plugin rewrites the whole file and knows no other.
func TestAStartAfterACrashReadsWhatHolds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "kept.json")
	f := &keptFile{path: func() string { return path }}
	doc := madeUp(50)
	store(t, f, doc)
	doc["first"] = map[string]any{"title": "First"}
	store(t, f, doc)
	first := copyJSON(t, doc)
	doc["second"] = map[string]any{"title": "Second"}
	store(t, f, doc)
	whole, _ := os.ReadFile(path)
	changes, _ := os.ReadFile(path + changesSuffix)

	put := func(whole, changes []byte) {
		t.Helper()
		if os.WriteFile(path, whole, 0o600) != nil || os.WriteFile(path+changesSuffix, changes, 0o600) != nil {
			t.Fatal("cannot write the fixture")
		}
	}
	older := mustJSON(t, map[string]any{"older": map[string]any{"title": "Written by an older plugin"}})
	for _, c := range []struct {
		name           string
		whole, changes []byte
		want           map[string]any
	}{
		{"every line", whole, changes, copyJSON(t, doc)},
		{"the last line torn", whole, changes[:len(changes)-9], first},
		{"the last line without its end", whole, changes[:len(changes)-1], first},
		{"the last line never written by the system", whole, append(append([]byte{}, changes[:len(changes)-9]...), make([]byte, 9)...), first},
		{"the changes of the file before", mustJSON(t, doc), changes, copyJSON(t, doc)},
		{"an older plugin wrote since", older, changes, map[string]any{"older": map[string]any{"title": "Written by an older plugin"}}},
		{"an empty changes file", whole, nil, madeUp(50)},
	} {
		put(c.whole, c.changes)
		again, got := started(t, path)
		if !reflect.DeepEqual(got, c.want) {
			t.Fatalf("%s: read %v", c.name, got)
		}
		// The first save after it leaves one whole file, which an older plugin reads too.
		got["later"] = map[string]any{"title": "Later"}
		store(t, again, got)
		var alone map[string]any
		raw, _ := os.ReadFile(path)
		if json.Unmarshal(raw, &alone) != nil || !reflect.DeepEqual(alone, got) || size(path+changesSuffix) != -1 {
			t.Fatalf("%s: the next save left %s beside %d bytes of changes", c.name, raw, size(path+changesSuffix))
		}
	}
}

func TestTheChangesFileIsFoldedBack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "kept.json")
	f := &keptFile{path: func() string { return path }}
	doc := madeUp(50)
	store(t, f, doc)
	folded := func(when string) {
		t.Helper()
		raw, _ := os.ReadFile(path)
		var alone map[string]any
		if json.Unmarshal(raw, &alone) != nil || !reflect.DeepEqual(alone, copyJSON(t, doc)) || size(path+changesSuffix) != -1 {
			t.Fatalf("%s: the whole file is not all there is", when)
		}
	}
	whole, longest := size(path), int64(0)
	for i := 0; size(path) == whole; i++ {
		if i > 1000 {
			t.Fatal("the changes file grew past its file")
		}
		longest = max(longest, size(path+changesSuffix))
		doc["session-001"].(map[string]any)["at"] = float64(1000 + i)
		doc["session-001"].(map[string]any)["title"] = strings.Repeat("x", 1+i%2)
		store(t, f, doc)
	}
	folded("at the size of its file")
	if longest < whole/2 || longest >= whole {
		t.Errorf("folded back at %d bytes of changes to a file of %d", longest, whole)
	}

	doc["more"] = map[string]any{"at": 1.0}
	store(t, f, doc)
	if err := f.save(mustJSON(t, doc), true); err != nil {
		t.Fatal(err)
	}
	folded("when asked, with nothing new")

	yesterday := time.Now().Add(-wholeFor)
	if err := os.Chtimes(path, yesterday, yesterday); err != nil {
		t.Fatal(err)
	}
	f, _ = started(t, path)
	doc["next day"] = map[string]any{"at": 2.0}
	store(t, f, doc)
	folded("a day after the whole file")
}

// Deleting the folder is how a user deletes what is kept (docs/maintenance.md), and it may happen
// while the proxy runs. What it writes next must not hang on a file that is gone.
func TestAFileDeletedMeanwhileIsWrittenWhole(t *testing.T) {
	path := filepath.Join(t.TempDir(), "kept.json")
	f := &keptFile{path: func() string { return path }}
	doc := madeUp(50)
	for i, gone := range []string{path, path + changesSuffix} {
		store(t, f, doc)
		doc["before"] = map[string]any{"at": float64(i)}
		store(t, f, doc)
		if err := os.Remove(gone); err != nil {
			t.Fatal(err)
		}
		doc["after"] = map[string]any{"at": float64(i)}
		store(t, f, doc)
		if _, got := started(t, path); !reflect.DeepEqual(got, copyJSON(t, doc)) {
			t.Fatalf("without %s, the next start read %v", filepath.Base(gone), got)
		}
	}
}

// refuse has the disk turn down writes to a file or, for a folder, new files in it.
func refuse(t *testing.T, paths ...string) (allow func()) {
	t.Helper()
	icacls := func(args ...string) error {
		out, err := exec.Command("icacls", args...).CombinedOutput()
		if err != nil {
			t.Logf("icacls %v: %v: %s", args, err, out)
		}
		return err
	}
	const everyone = "*S-1-1-0"
	was := map[string]os.FileMode{}
	allow = func() {
		for path, mode := range was {
			if runtime.GOOS == "windows" {
				_ = icacls(path, "/remove:d", everyone)
			} else {
				_ = os.Chmod(path, mode)
			}
			delete(was, path)
		}
	}
	t.Cleanup(allow)
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		was[path] = info.Mode().Perm()
		if runtime.GOOS == "windows" { // whose mode bits do not stop a new file in a folder
			err = icacls(path, "/deny", everyone+":(WD,AD)")
		} else {
			err = os.Chmod(path, was[path]&^0o222)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	return allow
}

func TestARefusedSaveLosesNoChange(t *testing.T) {
	path := filepath.Join(t.TempDir(), "kept.json")
	f := &keptFile{path: func() string { return path }}
	doc := madeUp(50)
	store(t, f, doc)
	doc["first"] = map[string]any{"title": "First"}
	store(t, f, doc)
	saved := copyJSON(t, doc)

	doc["second"] = map[string]any{"title": "Second"}
	for _, c := range []struct {
		refused string
		fold    bool
	}{{path + changesSuffix, false}, {filepath.Dir(path), true}} {
		allow := refuse(t, c.refused)
		err := f.save(mustJSON(t, doc), c.fold)
		allow()
		if err == nil {
			t.Fatalf("a save worked though %s takes no write", filepath.Base(c.refused))
		}
		if _, got := started(t, path); !reflect.DeepEqual(got, saved) {
			t.Fatalf("after a refused save, a start reads %v", got)
		}
	}
	doc["third"] = map[string]any{"title": "Third"}
	store(t, f, doc)
	if _, got := started(t, path); !reflect.DeepEqual(got, copyJSON(t, doc)) {
		t.Fatalf("once the disk takes it, a start reads %v", got)
	}
}

// stateAsKept is the state as a start keeps it, for a comparison.
func stateAsKept(t *testing.T) string {
	t.Helper()
	return string(mustJSON(t, state.Export()))
}

// What requests and the band said is there after a crash as after a stop, and a normal stop leaves
// it all in the two files an older plugin reads.
func TestAProxyStartsWithWhatTheLastOneKept(t *testing.T) {
	dataFolder(t)
	storedHistory(t, 200, 200, 3)
	newProxy(t)
	pass := time.Now()
	storePass(&pass)
	for i := range 6 {
		serveOne(t, i, i%2, "synthetic-key", time.Now().Add(-time.Minute))
		storePass(&pass)
	}
	want := stateAsKept(t)
	if size(statePath()+changesSuffix) <= 0 || size(namedPath()+changesSuffix) <= 0 {
		t.Fatal("the requests were not kept as changes")
	}
	check := func(when string) {
		t.Helper()
		if got := stateAsKept(t); got != want {
			t.Errorf("%s the state is\n%s\nwant\n%s", when, got, want)
		}
		if info, ok := namedMeta("claude:30000000-0000-4000-8000-000000000001"); !ok || info.Title != "Session 1" || info.Repository != "github.com/example/new" {
			t.Errorf("%s the session is %+v, %v", when, info, ok)
		}
	}
	newProxy(t)
	check("after a crash")

	// The next pass and a stop each leave the whole.
	storePass(&pass)
	for _, path := range []string{statePath(), namedPath()} {
		if size(path+changesSuffix) != -1 {
			t.Errorf("%s keeps its changes after a start that read them", filepath.Base(path))
		}
	}
	serveOne(t, 7, 1, "synthetic-key", time.Now())
	storePass(&pass)
	state.SettleSelectors() // as a stop does first
	want = stateAsKept(t)
	loops = &loopSet{cancel: func() {}}
	stopLoops()
	var alone core.Persisted
	raw, _ := os.ReadFile(statePath())
	if err := json.Unmarshal(raw, &alone); err != nil || string(mustJSON(t, alone)) != want {
		t.Errorf("state.json alone after a stop = %s, %v", raw, err)
	}
	for _, path := range []string{statePath(), namedPath()} {
		if size(path+changesSuffix) != -1 {
			t.Errorf("a stop left the changes of %s", filepath.Base(path))
		}
	}
	newProxy(t)
	check("after a stop")
}

// The state's error names a save the disk refused, and goes once one works.
func TestARefusedSaveIsTheStatesErrorUntilOneWorks(t *testing.T) {
	dataFolder(t)
	storedHistory(t, 200, 200, 3)
	newProxy(t)
	pass := time.Now()
	storePass(&pass)
	serveOne(t, 0, 0, "synthetic-key", time.Now().Add(-time.Minute))
	appendLog(state.TakeLog())
	allow := refuse(t, statePath()+changesSuffix, kitDir(), usageDir())
	saveState(false)
	saveNamed(false)
	allow()
	if got := state.Build().LastError; !strings.HasPrefix(got, "state file: ") {
		t.Fatalf("the error = %q", got)
	}
	noteSession("claude:later", namedSession{Title: "Later"}, time.Now())
	storePass(&pass)
	if got := state.Build().LastError; got != "" {
		t.Fatalf("a save went through, yet the error stays: %q", got)
	}
	want := stateAsKept(t)
	newProxy(t)
	if got := stateAsKept(t); got != want {
		t.Errorf("the state after a refused save = %s, want %s", got, want)
	}
	if _, ok := namedMeta("claude:30000000-0000-4000-8000-000000000000"); !ok {
		t.Error("the session named while the disk refused it is gone")
	}
}
