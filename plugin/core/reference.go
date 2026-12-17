package core

import (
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

func (s *State) accountReference(account string) string {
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
	sum := s.referenceDigest([]byte(`["` + strings.Join(parts, `","`) + `"]`))
	return "acc_" + base64.RawURLEncoding.EncodeToString(sum[:])
}

// Compare full identities before publishing references, including collisions
// with accounts outside this model and other providers.
func (s *State) referencesLocked(rows []ServingRow) {
	refs := map[string]string{}
	owners := map[string]string{}
	for _, account := range s.verified {
		if _, seen := refs[account]; seen {
			continue
		}
		ref := s.accountReference(account)
		refs[account] = ref
		if _, taken := owners[ref]; taken {
			owners[ref] = ""
		} else {
			owners[ref] = account
		}
	}
	for i, row := range rows {
		account := s.verified[row.ID]
		ref := refs[account]
		switch {
		case account == "" || s.inventory[row.ID].ID == "":
			rows[i].ReferenceReason = "identity_unverified"
		case owners[ref] != account:
			rows[i].ReferenceReason = "reference_collision"
		default:
			rows[i].Reference = ref
		}
	}
}
