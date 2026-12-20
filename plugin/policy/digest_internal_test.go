package policy

import (
	"os"
	"testing"

	"gopkg.in/yaml.v3"
)

// Arrays keep their order in the digest while object keys do not.
func TestDigestKeepsArrayOrder(t *testing.T) {
	digest := func(text string) string {
		t.Helper()
		var doc yaml.Node
		if err := yaml.Unmarshal([]byte(text), &doc); err != nil {
			t.Fatal(err)
		}
		rev, problems := Compile(doc.Content[0])
		if problems != nil {
			t.Fatalf("%s: %v", text, problems)
		}
		return rev.Digest
	}
	listed := digest(`{account_order: {claude: {by: listed, accounts: [acc_aa, acc_bb]}}}`)
	if reordered := digest(`{account_order: {claude: {accounts: [acc_aa, acc_bb], by: listed}}}`); reordered != listed {
		t.Fatalf("reordered keys: %s, %s", reordered, listed)
	}
	if swapped := digest(`{account_order: {claude: {by: listed, accounts: [acc_bb, acc_aa]}}}`); swapped == listed {
		t.Fatalf("swapped accounts share %s", listed)
	}
}

// The worked example is pinned with its payer rule and replacement orders. Independent fixture:
// SHA-256 of the example's effective object.
func TestExampleDigest(t *testing.T) {
	data, err := os.ReadFile("example.yaml")
	if err != nil {
		t.Fatal(err)
	}
	got, problem := Read(data)
	if problem != nil || got.Revision.Digest != "4bf3b928cd1c2061d66c76a7f7eee00ea16ae91571087cc23d7b2316417c8ae8" ||
		len(got.Revision.ClaudeExtraUsage) != 1 || !got.Revision.ClaudeExtraUsage[0].Automatic {
		t.Fatal(got.Revision, problem)
	}
}
