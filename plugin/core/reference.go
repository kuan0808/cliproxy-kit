package core

import (
	"crypto/sha256"
	"encoding/base64"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

type servingIdentity struct {
	account   string
	reference string
}

func validIdentityText(value string) bool {
	return value != "" && !strings.ContainsRune(value, utf8.RuneError) &&
		strings.TrimSpace(value) == value && strings.IndexFunc(value, unicode.IsControl) < 0
}

// Historical identities in the usage report survive removal and restart. Only a
// current host login can supply a management reference.
func canonicalIdentity(provider, account string) string {
	value, ok := strings.CutPrefix(account, provider+":")
	if !ok {
		return ""
	}
	switch provider {
	case "claude":
		seat, org, ok := strings.Cut(value, "/")
		if !ok || !validIdentityText(value) || uuid.Validate(seat) != nil || uuid.Validate(org) != nil {
			return ""
		}
		a, _ := uuid.Parse(seat)
		b, _ := uuid.Parse(org)
		if a == uuid.Nil || b == uuid.Nil {
			return ""
		}
		return "claude:" + a.String() + "/" + b.String()
	case "codex":
		if id := canonicalCodexID(value); id != "" {
			return "codex:" + id
		}
	}
	return ""
}

func canonicalCodexID(value string) string {
	if !validIdentityText(value) {
		return ""
	}
	if uuid.Validate(value) != nil {
		return value
	}
	u, _ := uuid.Parse(value)
	if u == uuid.Nil {
		return ""
	}
	return u.String()
}

func servingID(account, user string) servingIdentity {
	provider, id, _ := strings.Cut(account, ":")
	parts := []string{"quota-pilot/account/v1", provider}
	if provider == "claude" {
		seat, org, _ := strings.Cut(id, "/")
		parts = append(parts, org, seat)
	} else {
		if user == "" {
			return servingIdentity{account: account}
		}
		user = canonicalCodexID(user)
		if user == "" {
			return servingIdentity{}
		}
		parts = append(parts, id, user)
	}
	// Canonical JSON strings with control characters already excluded. Preserve
	// all other UTF-8 literally, including HTML characters and line separators.
	escape := strings.NewReplacer(`\`, `\\`, `"`, `\"`)
	for i, p := range parts {
		parts[i] = escape.Replace(p)
	}
	sum := sha256.Sum256([]byte(`["` + strings.Join(parts, `","`) + `"]`))
	return servingIdentity{account: account, reference: "acc_" + base64.RawURLEncoding.EncodeToString(sum[:])}
}
