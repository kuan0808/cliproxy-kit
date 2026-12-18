package policy

import (
	"testing"

	"gopkg.in/yaml.v3"
)

// Arrays keep their order in the digest while object keys do not. Listed account order is the
// policy's only array a draft can reach; it takes defaults only in this build, so the gate is
// lifted for this check alone.
func TestDigestKeepsArrayOrder(t *testing.T) {
	saved := defaultOnly
	defaultOnly = nil
	defer func() { defaultOnly = saved }()
	digest := func(text string) string {
		t.Helper()
		var doc yaml.Node
		if err := yaml.Unmarshal([]byte(text), &doc); err != nil {
			t.Fatal(err)
		}
		rev, problem := Compile(doc.Content[0])
		if problem != nil {
			t.Fatalf("%s: %v", text, problem)
		}
		return rev.Digest
	}
	listed := digest(`{version: 1, account_order: {claude: {by: listed, accounts: [acc_aa, acc_bb]}}}`)
	if reordered := digest(`{account_order: {claude: {accounts: [acc_aa, acc_bb], by: listed}}, version: 1}`); reordered != listed {
		t.Fatalf("reordered keys: %s, %s", reordered, listed)
	}
	if swapped := digest(`{version: 1, account_order: {claude: {by: listed, accounts: [acc_bb, acc_aa]}}}`); swapped == listed {
		t.Fatalf("swapped accounts share %s", listed)
	}
}
