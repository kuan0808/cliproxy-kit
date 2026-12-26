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

// The worked example is pinned with its payer rule, replacement orders and choice of accounts, and
// again without the choice, where it is the digest it had before there was one. Independent
// fixtures: SHA-256 of each effective object.
func TestExampleDigest(t *testing.T) {
	data, err := os.ReadFile("example.yaml")
	if err != nil {
		t.Fatal(err)
	}
	got, problem := Read(data)
	if problem != nil || got.Revision.Digest != "b0727d8fb7fd636a8973f192eb834e7710d1dd8a3d8a011383760ee70fe9ff24" ||
		len(got.Revision.ClaudeExtraUsage) != 1 || !got.Revision.ClaudeExtraUsage[0].Automatic {
		t.Fatal(got.Revision, problem)
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	fields := doc.Content[0].Content[1]
	for i := 0; i < len(fields.Content); i += 2 {
		if fields.Content[i].Value == "accounts_in_use" {
			fields.Content = append(fields.Content[:i], fields.Content[i+2:]...)
			break
		}
	}
	rev, problems := Compile(fields)
	if problems != nil || rev.Digest != "3b77e50c0dcbc1db6a20a29573050e103e3312445948579d386a5d5e153f9dc6" {
		t.Fatal(rev, problems)
	}
}
