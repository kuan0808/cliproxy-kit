package core

import (
	"crypto/sha256"
	"encoding/base64"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

// Historical identities in the usage report survive removal and restart. Only a
// current host login can supply a management reference.
func canonicalIdentity(provider, account string) string {
	value, ok := strings.CutPrefix(account, provider+":")
	if !ok || value == "" || !utf8.ValidString(value) || strings.TrimSpace(value) != value || strings.IndexFunc(value, unicode.IsControl) >= 0 {
		return ""
	}
	switch provider {
	case "claude":
		seat, org, ok := strings.Cut(value, "/")
		if !ok || uuid.Validate(seat) != nil || uuid.Validate(org) != nil {
			return ""
		}
		a, _ := uuid.Parse(seat)
		b, _ := uuid.Parse(org)
		if a == uuid.Nil || b == uuid.Nil {
			return ""
		}
		return "claude:" + a.String() + "/" + b.String()
	case "codex":
		if uuid.Validate(value) == nil {
			u, _ := uuid.Parse(value)
			if u == uuid.Nil {
				return ""
			}
			return "codex:" + u.String()
		}
		return account
	}
	return ""
}

func accountReference(account string) string {
	provider, id, _ := strings.Cut(account, ":")
	parts := []string{"quota-pilot/account/v1", provider}
	if provider == "claude" {
		seat, org, _ := strings.Cut(id, "/")
		parts = append(parts, org, seat)
	} else {
		parts = append(parts, id)
	}
	// Canonical JSON strings with control characters already excluded. Preserve
	// all other UTF-8 literally, including HTML characters and line separators.
	escape := strings.NewReplacer(`\`, `\\`, `"`, `\"`)
	for i, p := range parts {
		parts[i] = escape.Replace(p)
	}
	sum := sha256.Sum256([]byte(`["` + strings.Join(parts, `","`) + `"]`))
	return "acc_" + base64.RawURLEncoding.EncodeToString(sum[:])
}
