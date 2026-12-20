package core

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// Shared window keys understood by weekly clients. Only Claude uses "7d_<family>".
const (
	KindFiveHour = "5h"
	KindWeekly   = "7d"
)

// Window is one quota window of one credential.
type Window struct {
	Stale           bool      `json:"stale,omitempty"`
	Kind            string    `json:"kind"`
	DurationSeconds int       `json:"duration_seconds,omitempty"`
	Slot            string    `json:"slot,omitempty"`
	Family          string    `json:"family,omitempty"`
	Remaining       float64   `json:"remaining"` // 0..1
	ResetAt         time.Time `json:"reset_at,omitzero"`
	ResetInherited  bool      `json:"reset_inherited,omitempty"`
	PollHighReset   time.Time `json:"poll_high_reset,omitzero"`
	HeaderHighReset time.Time `json:"header_high_reset,omitzero"`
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
	return slices.Contains(policy.OrderProviders, provider)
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

func headerUsage(value string) (float64, bool) {
	used, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	return used, err == nil && used >= 0 && !math.IsInf(used, 1)
}

func claudeHeaderWindows(headers http.Header, now time.Time) ([]Window, bool) {
	valid := true
	type partial struct {
		util     float64
		reset    time.Time
		hasUtil  bool
		rejected bool
	}
	resetTime := func(value string) time.Time {
		f, err := strconv.ParseFloat(value, 64)
		if err != nil || !(f >= 0 && f <= 253402300799) {
			valid = false
		} else if f > 0 {
			return time.Unix(int64(f), 0).UTC()
		}
		return time.Time{}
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
				p.util, p.hasUtil = headerUsage(value)
				if !p.hasUtil {
					valid = false
				}
			case "-reset":
				p.reset = resetTime(value)
			case "-status":
				p.rejected = value == "rejected"
			}
		}
	}
	// A refusal names the limit that refused it (the representative claim) and when that resets,
	// also where it sends no window of that limit's own.
	if strings.TrimSpace(headers.Get("anthropic-ratelimit-unified-status")) == "rejected" {
		kind := claudeClaimKind(strings.TrimSpace(headers.Get("anthropic-ratelimit-unified-representative-claim")))
		if kind != "" {
			p := parts[kind]
			if p == nil {
				p = &partial{}
				parts[kind] = p
			}
			p.rejected = true
			if value := strings.TrimSpace(headers.Get("anthropic-ratelimit-unified-reset")); p.reset.IsZero() && value != "" {
				p.reset = resetTime(value)
			}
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
		w := Window{Kind: kind, Remaining: remaining, ResetAt: p.reset, ObservedAt: now, Source: "header"}
		out = append(out, w)
	}
	return out, valid
}

func codexReset(now time.Time, at, after float64) (time.Time, bool) {
	if at < 0 || at > 253402300799 || at != math.Trunc(at) ||
		after < 0 || after > 999999999 || after != math.Trunc(after) {
		return time.Time{}, false
	}
	if at > 0 {
		return time.Unix(int64(at), 0).UTC(), true
	}
	if after > 0 {
		return now.Add(time.Duration(after) * time.Second), true
	}
	return time.Time{}, true
}

func headerSeconds(value string) (int64, error) {
	if value == "" {
		return 0, nil
	}
	return strconv.ParseInt(value, 10, 64)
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
		minutes, err := strconv.Atoi(strings.TrimSpace(headers.Get(prefix + "window-minutes")))
		used, ok := headerUsage(headers.Get(prefix + "used-percent"))
		at, atErr := headerSeconds(headers.Get(prefix + "reset-at"))
		after, afterErr := headerSeconds(headers.Get(prefix + "reset-after-seconds"))
		reset, validReset := codexReset(now, float64(at), float64(after))
		if err != nil || !ok || minutes <= 0 || minutes > 999999999/60 || atErr != nil || afterErr != nil || !validReset {
			valid = false
			continue
		}
		w := Window{Kind: durationKind(minutes * 60), Slot: slot, Family: family, DurationSeconds: minutes * 60, Remaining: clamp01(1 - used/100), ResetAt: reset, ObservedAt: now, Source: "header"}
		if family != "" {
			w.Kind += "@" + family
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
func weeklyViewKind(kind string) bool {
	return kind == KindFiveHour || kind == KindWeekly || strings.HasPrefix(kind, "7d_")
}

type pollCoverage struct {
	keyed  map[string]bool
	slots  map[string]map[string]bool
	listed bool
}

func (p *pollCoverage) incomplete(w Window) bool {
	if p.keyed != nil {
		return (w.Kind == KindFiveHour || w.Kind == KindWeekly) && !p.keyed[w.Kind]
	}
	slots := p.slots[w.Family]
	return slots != nil && w.Slot != "" && !slots[w.Slot]
}

func (p *pollCoverage) covers(w Window) bool {
	if p.keyed != nil {
		return p.keyed[w.Kind] || p.listed && !slices.Contains(claudeKeyedKinds, w.Kind)
	}
	slots := p.slots[w.Family]
	if slots == nil {
		return p.listed && w.Family != "code-review"
	}
	return slots["primary"] && slots["secondary"]
}

func claudeReset(raw any) (time.Time, bool) {
	if raw == nil {
		return time.Time{}, true
	}
	s, _ := raw.(string)
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil || t.Unix() < 0 {
		return time.Time{}, false
	}
	if t.Equal(time.Unix(0, 0)) {
		return time.Time{}, true
	}
	return t.UTC(), true
}

func usageWindows(provider string, body []byte, now time.Time) ([]Window, *pollCoverage) {
	var members map[string]json.RawMessage
	if json.Unmarshal(body, &members) != nil {
		return nil, nil
	}
	doc := make(map[string]any, len(members))
	for key, raw := range members {
		var value any
		if json.Unmarshal(raw, &value) != nil {
			// A Claude member the windows do not come from, such as extra usage with a number
			// too large to hold, cannot cost the reading.
			if provider == "claude" && claudePollKind(key) == "" && key != "limits" {
				continue
			}
			return nil, nil
		}
		doc[key] = value
	}
	now = now.UTC()
	var out []Window
	switch provider {
	case "claude":
		// A usage reading names its windows, null for one the account lacks; an answer naming none
		// ({"error": …}, null) says nothing of them.
		coverage := &pollCoverage{keyed: make(map[string]bool)}
		for key, raw := range doc {
			kind := claudePollKind(key)
			if kind == "" {
				continue
			}
			coverage.keyed[kind] = true
			if raw == nil {
				continue
			}
			window, ok := raw.(map[string]any)
			util, okUtil := window["utilization"].(float64)
			reset, valid := claudeReset(window["resets_at"])
			if !ok || !okUtil || util < 0 || !valid {
				return nil, nil
			}
			w := Window{Kind: kind, Remaining: clamp01(1 - util/100), ResetAt: reset, ObservedAt: now, Source: "poll"}
			out = append(out, w)
		}
		// A model's own weekly limit is a `weekly_scoped` row of `limits`, named by the model it is
		// for, as Claude Code's usage screen reads it (checked against 2.1.321).
		rows, listed := doc["limits"].([]any)
		if len(coverage.keyed) == 0 || !listed && doc["limits"] != nil {
			return nil, nil
		}
		coverage.listed = listed
		for _, raw := range rows {
			row, _ := raw.(map[string]any)
			scope, _ := row["scope"].(map[string]any)
			model, _ := scope["model"].(map[string]any)
			name, _ := model["display_name"].(string)
			percent, okPercent := row["percent"].(float64)
			kind := ScopedKind(name)
			rowKind, _ := row["kind"].(string)
			if rowKind == "" {
				return nil, nil
			}
			if rowKind != "weekly_scoped" || scope["surface"] != nil {
				continue
			}
			reset, valid := claudeReset(row["resets_at"])
			if kind == "" || !okPercent || percent < 0 || !valid {
				return nil, nil
			}
			w := Window{Kind: kind, Remaining: clamp01(1 - percent/100), ResetAt: reset, ObservedAt: now, Source: "poll"}
			out = append(out, w)
		}
		return out, coverage
	case "codex":
		return codexUsage(doc, now)
	default:
		return nil, nil
	}
}

// Additional limits are independent of the shared slots, even at the same duration.
func codexUsage(doc map[string]any, now time.Time) ([]Window, *pollCoverage) {
	coverage := &pollCoverage{slots: make(map[string]map[string]bool)}
	var out []Window
	read := func(entry map[string]any, family string) bool {
		raw, named := entry["rate_limit"]
		if !named {
			return false
		}
		if raw == nil {
			coverage.slots[family] = map[string]bool{"primary": true, "secondary": true}
			return true
		}
		limits, ok := raw.(map[string]any)
		if !ok {
			return false
		}
		coverage.slots[family] = make(map[string]bool)
		start := len(out)
		for _, slot := range []string{"primary", "secondary"} {
			raw, named := limits[slot+"_window"]
			coverage.slots[family][slot] = named
			if raw == nil {
				continue
			}
			data, ok := raw.(map[string]any)
			if !ok {
				return false
			}
			seconds, _ := data["limit_window_seconds"].(float64)
			used, ok := data["used_percent"].(float64)
			if !ok || used < 0 || seconds <= 0 || seconds > 999999999 || seconds != math.Trunc(seconds) {
				return false
			}
			at, hasAt := data["reset_at"].(float64)
			after, hasAfter := data["reset_after_seconds"].(float64)
			reset, valid := codexReset(now, at, after)
			if !valid || !hasAt && data["reset_at"] != nil || !hasAfter && data["reset_after_seconds"] != nil {
				return false
			}
			w := Window{Kind: durationKind(int(seconds)), DurationSeconds: int(seconds), Slot: slot, Family: family, Remaining: clamp01(1 - used/100), ResetAt: reset, Source: "poll", ObservedAt: now}
			if family != "" {
				w.Kind += "@" + family
			}
			if len(out) > start && w.Kind == out[start].Kind {
				w.Kind += "#secondary"
			}
			out = append(out, w)
		}
		return len(out) > start || coverage.covers(Window{Family: family})
	}
	if !read(doc, "") {
		return nil, nil
	}
	rows, listed := doc["additional_rate_limits"].([]any)
	if !listed && doc["additional_rate_limits"] != nil {
		return nil, nil
	}
	coverage.listed = listed
	for _, item := range rows {
		row, _ := item.(map[string]any)
		family := codexFamily(row)
		if family == "" || coverage.slots[family] != nil || !read(row, family) {
			return nil, nil
		}
	}
	return out, coverage
}

func codexFamily(row map[string]any) string {
	name, _ := row["limit_name"].(string)
	if name == "" {
		name, _ = row["metered_feature"].(string)
	}
	return familyKey(name)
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

// CodexPlan keeps the plan name for state and log comparisons.
func CodexPlan(body []byte) string {
	var doc struct {
		PlanType string `json:"plan_type"`
	}
	if json.Unmarshal(body, &doc) != nil {
		return ""
	}
	if !planName.MatchString(strings.ReplaceAll(doc.PlanType, "_", " ")) {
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

// ExtraAmounts keeps Claude's units. DecimalPlaces gives the scale for display.
// These figures never participate in permission or routing decisions.
type ExtraAmounts struct {
	Currency      string  `json:"currency"`
	DecimalPlaces int     `json:"decimal_places"`
	MonthlyLimit  float64 `json:"monthly_limit"`
	UsedCredits   float64 `json:"used_credits"`
	Remaining     float64 `json:"remaining"`
}

// ExtraUsage describes the reading independently of the included quota.
type ExtraUsage struct {
	Amounts    *ExtraAmounts     `json:"amounts,omitempty"`
	Enabled    string            `json:"enabled"`
	Left       string            `json:"left"`
	ReadAt     *time.Time        `json:"read_at"`
	Stale      bool              `json:"stale"`
	ReasonCode string            `json:"reason_code"`
	Params     map[string]string `json:"reason_params,omitempty"`
	Reason     string            `json:"reason"`
}

// extraReasons is the English for each extra usage reason code.
var extraReasons = map[string]string{
	"extra_usage_unread":       "no usage reading of this account yet",
	"extra_usage_absent":       "the last usage reading does not mention extra usage",
	"extra_usage_unverified":   "the last usage reading mentions extra usage in a form not proven",
	"extra_usage_off":          "extra usage is off on this account",
	"extra_usage_left_unknown": "extra usage is on; what is left of its limit is not known",
	"extra_usage_some_left":    "extra usage is on, with some of its limit left",
	"extra_usage_used_up":      "extra usage is on and its limit is used up",
}

// extraReading belongs to the latest poll and is never persisted.
type extraReading struct {
	enabled, left, code, unproven string
	amounts                       *ExtraAmounts
}

// plainNumber is a number as the proven answer writes them: no exponent, no quotes.
var plainNumber = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?$`)

// extraMembers are the members of extra_usage the decoder reads, by exact name. Every other
// member, a differently cased one included, is not read.
var extraMembers = []string{"is_enabled", "monthly_limit", "used_credits", "utilization", "currency",
	"user_disabled", "spend_limit_reached", "disabled_reason", "daily", "weekly"}

var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)

func extraAmounts(m map[string]json.RawMessage) *ExtraAmounts {
	a := ExtraAmounts{DecimalPlaces: 2}
	if json.Unmarshal(m["currency"], &a.Currency) != nil || !currencyCode.MatchString(a.Currency) {
		return nil
	}
	if raw, ok := m["decimal_places"]; ok && (string(raw) == "null" || json.Unmarshal(raw, &a.DecimalPlaces) != nil || a.DecimalPlaces < 0 || a.DecimalPlaces > 9) {
		return nil
	}
	limit, validLimit := plainValue(m["monthly_limit"])
	used, validUse := plainValue(m["used_credits"])
	if !validLimit || !validUse || limit < 0 || used < 0 {
		return nil
	}
	a.MonthlyLimit, a.UsedCredits, a.Remaining = limit, used, max(0, limit-used)
	return &a
}

func claudeExtraUsage(body []byte) extraReading {
	doc, twice, ok := jsonMembers(body)
	if !ok {
		return extraReading{}
	}
	raw, found := doc["extra_usage"]
	if !found {
		return extraReading{"unknown", "unknown", "extra_usage_absent", "", nil}
	}
	m, dup, ok := jsonMembers(raw)
	if twice["extra_usage"] || !ok || slices.ContainsFunc(extraMembers, func(k string) bool { return dup[k] }) {
		return extraReading{"unknown", "unknown", "extra_usage_unverified", "shape", nil}
	}
	r := extraStatus(m)
	if !dup["decimal_places"] {
		r.amounts = extraAmounts(m)
	}
	return r
}

// Only the verified combination of flag, cap, use, currency and utilization
// can yield a positive reading. Displayable figures alone grant nothing.
func extraStatus(m map[string]json.RawMessage) extraReading {
	unverified := func(why string) extraReading {
		return extraReading{"unknown", "unknown", "extra_usage_unverified", why, nil}
	}
	leftUnknown := func(why string) extraReading {
		return extraReading{"on", "unknown", "extra_usage_left_unknown", why, nil}
	}
	literal := func(k string) (string, bool) {
		v, ok := m[k]
		return string(v), ok
	}
	not := func(k, want string) bool { v, ok := literal(k); return ok && v != want }
	switch flag, _ := literal("is_enabled"); {
	case flag == "false":
		return extraReading{"off", "unknown", "extra_usage_off", "", nil}
	case flag != "true":
		return unverified("flag")
	case not("user_disabled", "false") || not("disabled_reason", "null"):
		return unverified("state")
	}
	var currency string
	if json.Unmarshal(m["currency"], &currency) != nil || currency != "USD" {
		return leftUnknown("currency")
	}
	reached, hasReached := literal("spend_limit_reached")
	if not("daily", "null") || not("weekly", "null") || hasReached && reached != "true" && reached != "false" {
		return leftUnknown("state")
	}
	limit, ok := plainValue(m["monthly_limit"])
	if !ok || limit <= 0 {
		return leftUnknown("limit")
	}
	used, ok := plainValue(m["used_credits"])
	if !ok || used < 0 {
		return leftUnknown("use")
	}
	ratio, ok := plainValue(m["utilization"])
	if !ok || ratio < 0 || !extraTie(string(m["monthly_limit"]), string(m["used_credits"]), string(m["utilization"])) {
		return leftUnknown("tie")
	}
	left := extraLeft(limit, used)
	switch {
	case left == "some" && reached != "false":
		return leftUnknown("state")
	case left == "some":
		return extraReading{"on", "some", "extra_usage_some_left", "", nil}
	}
	return extraReading{"on", "none", "extra_usage_used_up", "", nil}
}

// jsonMembers is the members of a JSON object by exact name, with the names that appear more than
// once; ok is false for anything but one object.
func jsonMembers(raw []byte) (members map[string]json.RawMessage, twice map[string]bool, ok bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, nil, false
	}
	members, twice = map[string]json.RawMessage{}, map[string]bool{}
	for dec.More() {
		t, err := dec.Token()
		key, isKey := t.(string)
		var v json.RawMessage
		if err != nil || !isKey || dec.Decode(&v) != nil {
			return nil, nil, false
		}
		if _, seen := members[key]; seen {
			twice[key] = true
		}
		members[key] = v
	}
	if t, err := dec.Token(); err != nil || t != json.Delim('}') {
		return nil, nil, false
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, nil, false
	}
	return members, twice, true
}

// plainValue is a plain number's value; ok is false for anything else or one too large for a
// float.
func plainValue(raw json.RawMessage) (float64, bool) {
	if !plainNumber.Match(raw) {
		return 0, false
	}
	v, err := strconv.ParseFloat(string(raw), 64)
	return v, err == nil && !math.IsInf(v, 0)
}

// extraTie is the test proof P1 used to tie use and cap to one scale: use x 100 = cap x ratio,
// within half a unit of the last digit each number was written with. A use written with a fraction
// of zeros, other than zero itself, counts as rounded to the whole unit, since a serializer writes
// a whole number of hundredths that way while the provider computes the ratio from a finer spend.
func extraTie(capText, useText, ratioText string) bool {
	half := func(text string) float64 {
		_, frac, found := strings.Cut(text, ".")
		if !found {
			return .5
		}
		return .5 * math.Pow(10, -float64(len(frac)))
	}
	limit, _ := strconv.ParseFloat(capText, 64)
	used, _ := strconv.ParseFloat(useText, 64)
	ratio, _ := strconv.ParseFloat(ratioText, 64)
	hUse := half(useText)
	if _, frac, _ := strings.Cut(useText, "."); frac != "" && strings.Trim(frac, "0") == "" && used != 0 {
		hUse = .5
	}
	return math.Abs(used*100-limit*ratio) <= max(half(capText)*ratio, half(ratioText)*limit)+hUse*100+1e-9
}

// extraLeft is what is left of an extra usage limit, given a limit and a use proven to share one
// scale (claudeExtraUsage): "some" below the limit, "none" at or above it, and "unknown" for a
// limit that is not finite and positive or a use that is not finite and nonnegative.
func extraLeft(limit, used float64) string {
	switch {
	case math.IsNaN(limit) || math.IsInf(limit, 0) || limit <= 0 || math.IsNaN(used) || math.IsInf(used, 0) || used < 0:
		return "unknown"
	case used < limit:
		return "some"
	}
	return "none"
}
