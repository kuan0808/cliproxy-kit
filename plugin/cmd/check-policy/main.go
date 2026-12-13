// Command check-policy checks a policy snippet on stdin before any host decoding.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

func main() {
	if !check(os.Stdin, os.Stdout) {
		os.Exit(1)
	}
}

func check(in io.Reader, out io.Writer) bool {
	data, err := io.ReadAll(io.LimitReader(in, policy.MaxBytes+1))
	if err != nil {
		fmt.Fprintln(out, "settings: read_failed")
		return false
	}
	settings, problem := policy.Read(data)
	if problem != nil {
		fmt.Fprintln(out, problem)
		return false
	}
	if !settings.Status.Present {
		fmt.Fprintln(out, "policy: required")
		return false
	}
	return json.NewEncoder(out).Encode(settings.Status) == nil
}
