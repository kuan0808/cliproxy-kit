package core

import (
	"encoding/json"
	"math"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// Window kinds shared by every provider. Model-scoped weekly buckets use "7d_<family>".
const (
	KindFiveHour = "5h"
	KindWeekly   = "7d"
)

// Window is one quota window of one credential.
type Window struct {
	noClear         bool      // held readings from incomparable sources cannot authorize a clear
	Stale           bool      `json:"stale,omitempty"`
	Kind            string    `json:"kind"`
	DurationSeconds int       `json:"duration_seconds,omitempty"`
	Slot            string    `json:"slot,omitempty"`
	Family          string    `json:"family,omitempty"`
	Remaining       float64   `json:"remaining"` // 0..1
	ResetAt         time.Time `json:"reset_at,omitzero"`
	ObservedAt      time.Time `json:"observed_at"`
	Source          string    `json:"source"` // "header" or "poll"
}

// windowLabel is the human label shown by the band and the panel.
func windowLabel(kind string) string {
	switch kind {
	case KindFiveHour:
		return "5-hour"
	case KindWeekly:
		return "Weekly"
	}
	if family, ok := strings.CutPrefix(kind, "7d_"); ok {
		return "Weekly " + titleCase(family)
	}
	return kind
}

func titleCase(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

// ModelBucket maps a Claude model id to its model-scoped weekly bucket, or "" when none applies.
func ModelBucket(model string) string {
	m := strings.ToLower(model)
	switch {
	case strings.Contains(m, "opus"):
		return "7d_opus"
	case strings.Contains(m, "sonnet"):
		return "7d_sonnet"
	case strings.Contains(m, "fable"):
		return "7d_fable"
	}
	return ""
}

// ScopedKind is the window kind of a model's own weekly limit, from the name the provider gives the
// model ("Fable"): the kind that model's requests draw on (ModelBucket), else the name itself in a
// kind's letters; "" for no name.
func ScopedKind(name string) string {
	if bucket := ModelBucket(name); bucket != "" {
		return bucket
	}
	words := strings.FieldsFunc(strings.ToLower(name), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	if len(words) == 0 {
		return ""
	}
	return "7d_" + strings.Join(words, "_")
}

// claudeHeaderKind maps the window token in anthropic-ratelimit-unified-<token>-* headers, as
// Claude Code reads them (checked against 2.1.321).
func claudeHeaderKind(token string) string {
	switch token {
	case "5h":
		return KindFiveHour
	case "7d":
		return KindWeekly
	case "7d_opus", "7d_sonnet":
		return token
	case "7d_oi":
		// The weekly limit of the models a plan includes only up to a share of its week ("overage
		// included"): Claude Code calls it the Fable limit.
		return "7d_fable"
	}
	return ""
}

// claudeClaimKind maps the limit a refusal names in anthropic-ratelimit-unified-representative-claim,
// as Claude Code names them.
func claudeClaimKind(claim string) string {
	switch claim {
	case "seven_day_overage_included":
		return "7d_fable"
	}
	return claudePollKind(claim)
}

// claudeKeyedKinds are the window kinds a Claude usage reading names by a key of its own, null for
// one the account lacks. A model's own weekly limit (Fable's) is a row of its `limits` instead.
var claudeKeyedKinds = []string{KindFiveHour, KindWeekly, "7d_opus", "7d_sonnet"}

// claudePollKind maps the keys of the Claude OAuth usage endpoint body.
func claudePollKind(key string) string {
	switch key {
	case "five_hour":
		return KindFiveHour
	case "seven_day":
		return KindWeekly
	case "seven_day_opus":
		return "7d_opus"
	case "seven_day_sonnet":
		return "7d_sonnet"
	}
	return ""
}

// Supported reports whether quota-pilot reads a provider's quota, and so chooses its accounts.
// Other providers' requests are left to CLIProxyAPI's own routing and logged with their tokens.
func Supported(provider string) bool {
	return provider == "claude" || provider == "codex"
}

// WindowsFromHeaders reads quota windows from upstream response headers.
func WindowsFromHeaders(provider string, headers http.Header, now time.Time) []Window {
	windows, _ := readHeaders(provider, headers, now)
	return windows
}

func readHeaders(provider string, headers http.Header, now time.Time) ([]Window, bool) {
	switch provider {
	case "claude":
		return claudeHeaderWindows(headers, now.UTC())
	case "codex":
		return readCodexHeaders(headers, now.UTC())
	}
	return nil, true
}

func claudeHeaderWindows(headers http.Header, now time.Time) ([]Window, bool) {
	valid := true
	type partial struct {
		util, reset float64
		hasUtil     bool
		hasReset    bool
		rejected    bool
	}
	parts := map[string]*partial{}
	for name, values := range headers {
		if len(values) == 0 {
			continue
		}
		rest, ok := strings.CutPrefix(strings.ToLower(name), "anthropic-ratelimit-unified-")
		if !ok {
			continue
		}
		value := strings.TrimSpace(values[len(values)-1])
		for _, suffix := range []string{"-utilization", "-reset", "-status"} {
			token, okSuffix := strings.CutSuffix(rest, suffix)
			if !okSuffix {
				continue
			}
			kind := claudeHeaderKind(token)
			if kind == "" {
				continue
			}
			p := parts[kind]
			if p == nil {
				p = &partial{}
				parts[kind] = p
			}
			switch suffix {
			case "-utilization":
				if f, err := strconv.ParseFloat(value, 64); err == nil && f >= 0 && f <= 1 {
					p.util, p.hasUtil = f, true
				} else {
					valid = false
				}
			case "-reset":
				if f, err := strconv.ParseFloat(value, 64); err == nil && f > 0 && f <= 253402300799 {
					p.reset, p.hasReset = f, true
				} else {
					valid = false
				}
			case "-status":
				p.rejected = value == "rejected"
			}
		}
	}
	// A refusal names the limit that refused it (the representative claim) and when that resets,
	// also where it sends no window of that limit's own.
	if strings.TrimSpace(headers.Get("anthropic-ratelimit-unified-status")) == "rejected" {
		kind := claudeClaimKind(strings.TrimSpace(headers.Get("anthropic-ratelimit-unified-representative-claim")))
		if _, own := parts[kind]; kind != "" && !own {
			p := &partial{rejected: true}
			if f, err := strconv.ParseFloat(strings.TrimSpace(headers.Get("anthropic-ratelimit-unified-reset")), 64); err == nil {
				p.reset, p.hasReset = f, true
			}
			parts[kind] = p
		}
	}
	var out []Window
	for kind, p := range parts {
		if !p.hasUtil && !p.rejected {
			continue
		}
		remaining := clamp01(1 - p.util)
		if p.rejected {
			remaining = 0
		}
		w := Window{Kind: kind, Remaining: remaining, ObservedAt: now, Source: "header"}
		if p.hasReset && p.reset > 0 && p.reset <= 253402300799 {
			w.ResetAt = time.Unix(int64(p.reset), 0).UTC()
		}
		out = append(out, w)
	}
	return out, valid
}

// Both ordinary HTTP and the host's WebSocket bridge namespace extra limits.
// With no explicit name use the namespace, never the account-wide slots.
var codexHeader = regexp.MustCompile(`^x-codex-(?:([a-z0-9_.-]+)-)?(primary|secondary)-used-percent$`)

func readCodexHeaders(headers http.Header, now time.Time) ([]Window, bool) {
	var out []Window
	valid := true
	for name := range headers {
		m := codexHeader.FindStringSubmatch(strings.ToLower(name))
		if m == nil {
			continue
		}
		family, slot := m[1], m[2]
		prefix := "x-codex-"
		if family != "" {
			prefix += family + "-"
			if label := headers.Get(prefix + "limit-name"); label != "" {
				family = label
			} else {
				family = strings.TrimPrefix(family, "additional-")
			}
			family = familyKey(family)
			if family == "" {
				valid = false
				continue
			}
		}
		prefix += slot + "-"
		minutes, e1 := strconv.Atoi(strings.TrimSpace(headers.Get(prefix + "window-minutes")))
		used, e2 := strconv.ParseFloat(strings.TrimSpace(headers.Get(prefix+"used-percent")), 64)
		if e1 != nil || e2 != nil || minutes <= 0 || minutes > 999999999/60 || !(used >= 0 && used <= 100) {
			valid = false
			continue
		}
		w := Window{Kind: durationKind(minutes * 60), Slot: slot, Family: family, DurationSeconds: minutes * 60, Remaining: 1 - used/100, ObservedAt: now.UTC(), Source: "header"}
		if family != "" {
			w.Kind += "@" + family
		}
		if value := headers.Get(prefix + "reset-at"); value != "" {
			at, err := strconv.ParseInt(value, 10, 64)
			if err != nil || at <= 0 || at > 253402300799 {
				valid = false
				continue
			}
			w.ResetAt = time.Unix(at, 0).UTC()
		} else if value := headers.Get(prefix + "reset-after-seconds"); value != "" {
			after, err := strconv.ParseInt(value, 10, 64)
			if err != nil || after < 0 || after > 999999999 {
				valid = false
				continue
			}
			w.ResetAt = now.Add(time.Duration(after) * time.Second).UTC()
		}
		out = append(out, w)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Slot < out[j].Slot })
	seen := map[string]bool{}
	for i, w := range out {
		if seen[w.Kind] {
			if w.Slot != "secondary" || seen[w.Kind+"#secondary"] {
				return nil, false
			}
			out[i].Kind += "#secondary"
		}
		seen[out[i].Kind] = true
	}
	return out, valid
}

// Reuse the usage endpoint's credit and plan rules on forwarded scalar headers.
func codexHeaderDetails(h http.Header) (string, Credits, bool) {
	fields := map[string]any{}
	if s := h.Get("X-Codex-Credits-Balance"); s != "" {
		fields["balance"] = s
	}
	for _, key := range []string{"unlimited", "has_credits"} {
		if s := h.Get("X-Codex-Credits-" + strings.ReplaceAll(key, "_", "-")); s == "true" || s == "false" {
			fields[key] = s == "true"
		}
	}
	plan := h.Get("X-Codex-Plan-Type")
	if plan == "" && len(fields) == 0 {
		return "", Credits{}, false
	}
	body, _ := json.Marshal(map[string]any{"plan_type": plan, "credits": fields})
	return CodexPlan(body), CodexCredits(body), len(fields) > 0
}

func durationKind(seconds int) string {
	for _, unit := range []struct {
		n      int
		suffix string
	}{{86400, "d"}, {3600, "h"}, {60, "m"}, {1, "s"}} {
		if seconds%unit.n == 0 {
			return strconv.Itoa(seconds/unit.n) + unit.suffix
		}
	}
	return ""
}

// Only these readings have the meaning understood by weekly clients and the original log.
func legacyKind(kind string) bool {
	return kind == KindFiveHour || kind == KindWeekly || strings.HasPrefix(kind, "7d_")
}

// WindowsFromUsageBody reads quota windows from a provider usage endpoint response; whether the
// response was one, a full reading, which names every window the account has by a key; and whether
// it lists each model's own weekly limit too (scoped), so that one it leaves out is one the account
// lacks.
func WindowsFromUsageBody(provider string, body []byte, now time.Time) (windows []Window, full, scoped bool) {
	var doc map[string]any
	if json.Unmarshal(body, &doc) != nil {
		return nil, false, false
	}
	return usageWindows(provider, doc, now.UTC())
}

func usageWindows(provider string, doc map[string]any, now time.Time) ([]Window, bool, bool) {
	var scoped bool
	var out []Window
	switch provider {
	case "claude":
		// A usage reading names its windows, null for one the account lacks; an answer naming none
		// ({"error": …}, null) says nothing of them.
		named := false
		for key := range doc {
			named = named || claudePollKind(key) != ""
		}
		if !named {
			return nil, false, false
		}
		for key, raw := range doc {
			kind := claudePollKind(key)
			window, ok := raw.(map[string]any)
			if kind == "" || raw == nil {
				continue
			}
			util, okUtil := window["utilization"].(float64)
			if !ok || !okUtil || util < 0 || util > 100 {
				return nil, false, false
			}
			w := Window{Kind: kind, Remaining: clamp01(1 - util/100), ObservedAt: now, Source: "poll"}
			if raw := window["resets_at"]; raw != nil {
				s, _ := raw.(string)
				t, err := time.Parse(time.RFC3339Nano, s)
				if err != nil || t.Unix() <= 0 {
					return nil, false, false
				}
				w.ResetAt = t.UTC()
			}
			out = append(out, w)
		}
		// A model's own weekly limit is a `weekly_scoped` row of `limits`, named by the model it is
		// for, as Claude Code's usage screen reads it (checked against 2.1.321).
		rows, listed := doc["limits"].([]any)
		if !listed && doc["limits"] != nil {
			return nil, false, false
		}
		scoped = listed
		for _, raw := range rows {
			row, _ := raw.(map[string]any)
			scope, _ := row["scope"].(map[string]any)
			model, _ := scope["model"].(map[string]any)
			name, _ := model["display_name"].(string)
			percent, okPercent := row["percent"].(float64)
			kind := ScopedKind(name)
			if row["kind"] == nil {
				return nil, false, false
			}
			if row["kind"] != "weekly_scoped" || scope["surface"] != nil {
				continue
			}
			if kind == "" || !okPercent || percent < 0 || percent > 100 {
				return nil, false, false
			}
			w := Window{Kind: kind, Remaining: clamp01(1 - percent/100), ObservedAt: now, Source: "poll"}
			if raw := row["resets_at"]; raw != nil {
				s, _ := raw.(string)
				t, err := time.Parse(time.RFC3339Nano, s)
				if err != nil || t.Unix() <= 0 {
					return nil, false, false
				}
				w.ResetAt = t.UTC()
			}
			out = append(out, w)
		}
	case "codex":
		return codexUsage(doc, now.UTC())
	default:
		return nil, false, false
	}
	return out, len(out) > 0, scoped
}

// Additional limits are independent of the shared slots, even at the same duration.
func codexUsage(doc map[string]any, now time.Time) ([]Window, bool, bool) {
	var out []Window
	read := func(raw any, family string) bool {
		limits, ok := raw.(map[string]any)
		if !ok {
			return false
		}
		start := len(out)
		for _, slot := range []string{"primary", "secondary"} {
			raw := limits[slot+"_window"]
			if raw == nil {
				continue
			}
			data, ok := raw.(map[string]any)
			if !ok {
				return false
			}
			seconds, _ := data["limit_window_seconds"].(float64)
			used, ok := data["used_percent"].(float64)
			if !ok || used < 0 || used > 100 || seconds <= 0 || seconds > 999999999 || seconds != math.Trunc(seconds) {
				return false
			}
			w := Window{Kind: durationKind(int(seconds)), DurationSeconds: int(seconds), Slot: slot, Family: family, Remaining: 1 - used/100, Source: "poll", ObservedAt: now}
			if family != "" {
				w.Kind += "@" + family
			}
			if len(out) > start && w.Kind == out[start].Kind {
				w.Kind += "#secondary"
			}
			if data["reset_at"] != nil {
				at, _ := data["reset_at"].(float64)
				if at <= 0 || at != math.Trunc(at) || at > 253402300799 {
					return false
				}
				w.ResetAt = time.Unix(int64(at), 0).UTC()
			} else if data["reset_after_seconds"] != nil {
				after, _ := data["reset_after_seconds"].(float64)
				if after <= 0 || after != math.Trunc(after) || after > 999999999 {
					return false
				}
				w.ResetAt = now.Add(time.Duration(after) * time.Second)
			}
			out = append(out, w)
		}
		return len(out) > start
	}
	if !read(doc["rate_limit"], "") {
		return nil, false, false
	}
	rows, listed := doc["additional_rate_limits"].([]any)
	if !listed && doc["additional_rate_limits"] != nil {
		return nil, false, false
	}
	seen := map[string]bool{}
	for _, item := range rows {
		row, _ := item.(map[string]any)
		family := codexFamily(row)
		if family == "" || seen[family] || !read(row["rate_limit"], family) {
			return nil, false, false
		}
		seen[family] = true
	}
	return out, true, listed
}

func codexFamily(row map[string]any) string {
	name, _ := row["limit_name"].(string)
	if name == "" {
		name, _ = row["metered_feature"].(string)
	}
	return familyKey(name)
}

// A missing list says nothing about previously observed families. Within
// a listed family a missing slot differs from an explicitly null slot.
func coversWindow(doc map[string]any, provider string, old Window, listed bool) bool {
	if provider == "claude" {
		for key := range doc {
			if claudePollKind(key) == old.Kind {
				return true
			}
		}
		return listed && !slices.Contains(claudeKeyedKinds, old.Kind)
	}
	if old.Slot == "" {
		return true // 0.4.1 recorded no slot
	}
	slots, _ := doc["rate_limit"].(map[string]any)
	if old.Family != "" {
		if !listed {
			return false
		}
		rows, _ := doc["additional_rate_limits"].([]any)
		slots = nil
		for _, item := range rows {
			row, _ := item.(map[string]any)
			if codexFamily(row) == old.Family {
				slots, _ = row["rate_limit"].(map[string]any)
				break
			}
		}
		if slots == nil {
			return true // explicitly removed family
		}
	}
	_, named := slots[old.Slot+"_window"]
	return named
}

var familyName = regexp.MustCompile(`^[a-z0-9][a-z0-9_. -]{0,63}$`)

func familyKey(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	if !familyName.MatchString(name) {
		return ""
	}
	return strings.Join(strings.Fields(name), "_")
}

func clamp01(f float64) float64 {
	if math.IsNaN(f) {
		return 0
	}
	return math.Max(0, math.Min(1, f))
}

// planName is a plan name fit to show: letters, digits, spaces and . + -, at most 40, as Claude Code
// takes the profile's own.
var planName = regexp.MustCompile(`^[\p{L}\p{N}](?:[\p{L}\p{N} .+-]{0,38}[\p{L}\p{N}+])?$`)

// ClaudePlan names the subscription in an Anthropic OAuth profile response: as the provider names
// it (`plan_display_name`, "Ultra"), else Team, Max 20x, Max 5x, Max, Pro or Free by what the
// profile tells; "" when the response does not say.
func ClaudePlan(body []byte) string {
	var doc struct {
		Account struct {
			HasMax *bool `json:"has_claude_max"`
			HasPro *bool `json:"has_claude_pro"`
		} `json:"account"`
		Organization struct {
			Type   string `json:"organization_type"`
			Status string `json:"subscription_status"`
			Tier   string `json:"rate_limit_tier"`
			Name   string `json:"plan_display_name"`
		} `json:"organization"`
	}
	if json.Unmarshal(body, &doc) != nil {
		return ""
	}
	if planName.MatchString(doc.Organization.Name) {
		return doc.Organization.Name
	}
	tier := strings.ToLower(doc.Organization.Tier)
	switch {
	case strings.EqualFold(doc.Organization.Type, "claude_team") && strings.EqualFold(doc.Organization.Status, "active"):
		return "Team"
	case doc.Account.HasMax != nil && *doc.Account.HasMax:
		switch {
		case strings.Contains(tier, "20x"):
			return "Max 20x"
		case strings.Contains(tier, "5x"):
			return "Max 5x"
		}
		return "Max"
	case doc.Account.HasPro != nil && *doc.Account.HasPro:
		return "Pro"
	case doc.Account.HasMax != nil && doc.Account.HasPro != nil:
		return "Free"
	}
	return ""
}

// CodexPlan names the ChatGPT plan in a Codex usage response, with the names the management
// panel uses; "" when the response does not say.
func CodexPlan(body []byte) string {
	var doc struct {
		PlanType string `json:"plan_type"`
	}
	if json.Unmarshal(body, &doc) != nil || !planName.MatchString(doc.PlanType) {
		return ""
	}
	switch strings.ToLower(doc.PlanType) {
	case "pro":
		return "Pro 200"
	case "prolite":
		return "Pro 100"
	}
	return titleCase(strings.ToLower(doc.PlanType))
}

// Credits is what a Codex usage answer says of the account's credits: State is "unlimited",
// "some", "none" or "unknown", and Balance is the provider's figure as read, set exactly when the
// state is some or none.
type Credits struct {
	State   string
	Balance *float64
}

// decimal is a balance as the answer may type it, in a string or as a JSON number: "inf", "NaN"
// and the like are not numbers.
var decimal = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$`)

// CodexCredits reads the credits object at the top level of a Codex usage answer, where the Codex
// client's model has it. has_credits is read only so as never to contradict the Codex client: no
// "some" where it shows no credits, no "none" where it shows them available.
func CodexCredits(body []byte) Credits {
	var doc struct {
		Credits *struct {
			Balance    json.RawMessage `json:"balance"`
			Unlimited  json.RawMessage `json:"unlimited"`
			HasCredits json.RawMessage `json:"has_credits"`
		} `json:"credits"`
	}
	if json.Unmarshal(body, &doc) != nil || doc.Credits == nil {
		return Credits{State: "unknown"}
	}
	// Only the JSON values true and false count; anything else is taken as missing.
	flag := func(raw json.RawMessage) string {
		if v := string(raw); v == "true" || v == "false" {
			return v
		}
		return ""
	}
	unlimited, has := flag(doc.Credits.Unlimited), flag(doc.Credits.HasCredits)
	text := string(doc.Credits.Balance)
	var quoted string
	if json.Unmarshal(doc.Credits.Balance, &quoted) == nil {
		text = strings.TrimSpace(quoted)
	}
	balance, errParse := strconv.ParseFloat(text, 64)
	number := decimal.MatchString(text) && errParse == nil && !math.IsInf(balance, 0)
	switch {
	case unlimited == "true":
		return Credits{State: "unlimited"}
	case number && balance > 0 && has != "false":
		return Credits{State: "some", Balance: &balance}
	case number && balance == 0 && unlimited == "false" && has != "true":
		balance = 0 // not -0
		return Credits{State: "none", Balance: &balance}
	}
	return Credits{State: "unknown"}
}
