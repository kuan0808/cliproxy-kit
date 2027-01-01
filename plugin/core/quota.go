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

	// A conflicting high cannot prove another fall until it is read again.
	Conflicted bool        `json:"conflicted,omitempty"`
	Moved      *movedReset `json:"moved,omitempty"`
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

// readHeaders reads the limits a response's headers tell of, and names those it tells of illegibly:
// a Claude one by its kind, a Codex one by its family and slot.
func readHeaders(provider string, headers http.Header, now time.Time) (windows, bad []Window) {
	switch provider {
	case "claude":
		return claudeHeaderWindows(headers, now.UTC())
	case "codex":
		return readCodexHeaders(headers, now.UTC())
	}
	return nil, nil
}

func headerUsage(value string) (float64, bool) {
	used, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	return used, err == nil && used >= 0 && !math.IsInf(used, 1)
}

func claudeHeaderWindows(headers http.Header, now time.Time) (windows, bad []Window) {
	type partial struct {
		util     float64
		reset    time.Time
		hasUtil  bool
		rejected bool
		bad      bool
	}
	readReset := func(p *partial, value string) {
		f, err := strconv.ParseFloat(value, 64)
		if err != nil || !(f >= 0 && f <= 253402300799) {
			p.bad = true
		} else if f > 0 {
			p.reset = time.Unix(int64(f), 0).UTC()
		}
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
				p.bad = p.bad || !p.hasUtil
			case "-reset":
				readReset(p, value)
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
				readReset(p, value)
			}
		}
	}
	for kind, p := range parts {
		if p.bad {
			bad = append(bad, Window{Kind: kind})
			continue
		}
		if !p.hasUtil && !p.rejected {
			continue
		}
		remaining := clamp01(1 - p.util)
		if p.rejected {
			remaining = 0
		}
		w := Window{Kind: kind, Remaining: remaining, ResetAt: p.reset, ObservedAt: now, Source: "header"}
		windows = append(windows, w)
	}
	return windows, bad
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

func readCodexHeaders(headers http.Header, now time.Time) (windows, bad []Window) {
	type limit struct{ family, slot string }
	read := map[limit]Window{} // of no length: illegible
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
				continue // a limit no window can name
			}
		}
		prefix += slot + "-"
		w := Window{Slot: slot, Family: family, ObservedAt: now, Source: "header"}
		length := strings.TrimSpace(headers.Get(prefix + "window-minutes"))
		minutes, err := strconv.Atoi(length)
		used, ok := headerUsage(headers.Get(prefix + "used-percent"))
		at, atErr := headerSeconds(headers.Get(prefix + "reset-at"))
		after, afterErr := headerSeconds(headers.Get(prefix + "reset-after-seconds"))
		reset, validReset := codexReset(now, float64(at), float64(after))
		validReset = validReset && atErr == nil && afterErr == nil
		if ok && used == 0 && validReset && reset.IsZero() && (length == "" || err == nil && minutes == 0) {
			continue // an empty slot, which the Codex client takes for no window
		}
		if err == nil && ok && validReset && minutes > 0 && minutes <= 999999999/60 {
			w.DurationSeconds, w.Remaining, w.ResetAt = minutes*60, clamp01(1-used/100), reset
		}
		key := limit{family, slot}
		if other, again := read[key]; again {
			w = newerReading(other, w)
		}
		read[key] = w
	}
	for _, w := range read {
		if w.DurationSeconds == 0 {
			bad = append(bad, w)
			continue
		}
		w.Kind = durationKind(w.DurationSeconds)
		if w.Family != "" {
			w.Kind += "@" + w.Family
		}
		if w.Slot == "secondary" && read[limit{w.Family, "primary"}].DurationSeconds == w.DurationSeconds {
			w.Kind += "#secondary"
		}
		windows = append(windows, w)
	}
	sort.Slice(windows, func(i, j int) bool { return windows[i].Slot < windows[j].Slot })
	return windows, bad
}

// newerReading joins two readings of one limit. A WebSocket turn carries those of its handshake and
// of its last quota event, which can spell a family two ways: the window that resets later is the
// newer one, and within a window use only grows. Of two lengths neither can be told right.
func newerReading(a, b Window) Window {
	if a.DurationSeconds != b.DurationSeconds {
		a.DurationSeconds = 0
		return a
	}
	if a.ResetAt.After(b.ResetAt) {
		a, b = b, a
	}
	if a.ResetAt.IsZero() || b.ResetAt.Sub(a.ResetAt) <= WindowJitter*time.Millisecond {
		b.Remaining = min(a.Remaining, b.Remaining)
	}
	return b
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

// pollCoverage is what a usage answer says of the limits it gives no figure for: that the account
// has none (covers), or nothing where it should have told (lost).
type pollCoverage struct {
	keyed  map[string]bool            // Claude: the kinds it names; false for one it names illegibly
	slots  map[string]map[string]bool // Codex: by family, "" for the shared limits, the slots it names; false for one it names illegibly
	listed bool                       // it lists every other limit the account has
	broken bool                       // it lists some, but not all can be told
}

// covers tells whether the answer rules a limit out, where it gives no figure for it.
func (p *pollCoverage) covers(w Window) bool {
	if p.keyed != nil {
		if legible, named := p.keyed[w.Kind]; named {
			return legible
		}
		return p.listed && !slices.Contains(claudeKeyedKinds, w.Kind)
	}
	slots := p.slots[w.Family]
	if slots == nil {
		return p.listed && w.Family != "code-review"
	}
	return slots["primary"] && slots["secondary"]
}

// lost tells whether the answer should have told of a limit it gives no figure for: a figure held
// from before is then no longer current. Where it leaves out a list or key it need not carry, the
// figure ages instead.
func (p *pollCoverage) lost(w Window) bool {
	if p.keyed != nil {
		if legible, named := p.keyed[w.Kind]; named {
			return !legible
		}
		return w.Kind == KindFiveHour || w.Kind == KindWeekly || p.broken && !slices.Contains(claudeKeyedKinds, w.Kind)
	}
	if p.slots[w.Family] == nil {
		return w.Family == "" || p.broken && w.Family != "code-review"
	}
	return !p.covers(w)
}

// word is what the answer says of a limit of wordKeys, before any figure it gives: that the account
// has none, limitLost for one told of illegibly, "" for one it leaves out.
func (p *pollCoverage) word(key string) string {
	legible, named := p.slots[""][key]
	if p.keyed != nil {
		legible, named = p.keyed[key]
		if !named && !slices.Contains(claudeKeyedKinds, key) {
			legible, named = p.listed, p.listed || p.broken
		}
	}
	switch {
	case !named:
		return ""
	case legible:
		return limitNone
	}
	return limitLost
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

// number is a JSON number that a float64 can hold.
func number(raw any) (float64, bool) {
	n, ok := raw.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := n.Float64()
	return f, err == nil
}

// usageWindows reads the limits a usage answer gives a figure for. One that gives none and rules
// out none of the limits it always names is not readable.
func usageWindows(provider string, body []byte, now time.Time) (windows []Window, coverage *pollCoverage, readable bool) {
	// Numbers stay as written, so that one too large to hold costs only its own limit.
	var doc map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if !json.Valid(body) || decoder.Decode(&doc) != nil {
		return nil, &pollCoverage{}, false
	}
	switch provider {
	case "claude":
		return claudeUsageWindows(doc, now.UTC())
	case "codex":
		return codexUsage(doc, now.UTC())
	}
	return nil, &pollCoverage{}, false
}

func claudeUsageWindows(doc map[string]any, now time.Time) ([]Window, *pollCoverage, bool) {
	coverage := &pollCoverage{keyed: make(map[string]bool)}
	var out []Window
	says := false
	read := func(kind string, window map[string]any, figure string) {
		used, ok := number(window[figure])
		reset, valid := claudeReset(window["resets_at"])
		if !ok || used < 0 || !valid {
			coverage.keyed[kind] = false
			return
		}
		out = append(out, Window{Kind: kind, Remaining: clamp01(1 - used/100), ResetAt: reset, ObservedAt: now, Source: "poll"})
	}
	// A usage reading names its windows, null for one the account lacks; an answer naming none
	// ({"error": …}, null) says nothing of them.
	for key, raw := range doc {
		kind := claudePollKind(key)
		if kind == "" {
			continue
		}
		coverage.keyed[kind] = true
		if raw == nil {
			says = true
			continue
		}
		window, _ := raw.(map[string]any)
		read(kind, window, "utilization")
	}
	// A model's own weekly limit is a `weekly_scoped` row of `limits`, named by the model it is
	// for, as Claude Code's usage screen reads it (checked against 2.1.321).
	rows, listed := doc["limits"].([]any)
	coverage.broken = !listed && doc["limits"] != nil
	for _, raw := range rows {
		row, _ := raw.(map[string]any)
		rowKind, _ := row["kind"].(string)
		scope, _ := row["scope"].(map[string]any)
		if rowKind != "" && (rowKind != "weekly_scoped" || scope["surface"] != nil) {
			continue
		}
		model, _ := scope["model"].(map[string]any)
		name, _ := model["display_name"].(string)
		kind := ScopedKind(name)
		if rowKind == "" || kind == "" {
			coverage.broken = true // the row can be any model's
			continue
		}
		read(kind, row, "percent")
	}
	coverage.listed = listed && !coverage.broken
	return out, coverage, says || len(out) > 0
}

// Additional limits are independent of the shared slots, even at the same duration.
func codexUsage(doc map[string]any, now time.Time) ([]Window, *pollCoverage, bool) {
	coverage := &pollCoverage{slots: make(map[string]map[string]bool)}
	var out []Window
	readSlot := func(raw any, slot, family string) bool {
		data, _ := raw.(map[string]any)
		seconds, sized := number(data["limit_window_seconds"])
		used, ok := number(data["used_percent"])
		at, hasAt := number(data["reset_at"])
		after, hasAfter := number(data["reset_after_seconds"])
		reset, valid := codexReset(now, at, after)
		valid = valid && (hasAt || data["reset_at"] == nil) && (hasAfter || data["reset_after_seconds"] == nil)
		if ok && used == 0 && sized && seconds == 0 && valid && reset.IsZero() {
			return true // a slot with nothing in it holds no window, as null does
		}
		if !ok || used < 0 || seconds <= 0 || seconds > 999999999 || seconds != math.Trunc(seconds) || !valid {
			return false
		}
		w := Window{Kind: durationKind(int(seconds)), DurationSeconds: int(seconds), Slot: slot, Family: family, Remaining: clamp01(1 - used/100), ResetAt: reset, Source: "poll", ObservedAt: now}
		if family != "" {
			w.Kind += "@" + family
		}
		if slices.ContainsFunc(out, func(other Window) bool { return other.Kind == w.Kind }) {
			w.Kind += "#secondary"
		}
		out = append(out, w)
		return true
	}
	read := func(entry map[string]any, family string) {
		raw, named := entry["rate_limit"]
		if named && raw == nil {
			coverage.slots[family] = map[string]bool{"primary": true, "secondary": true}
			return
		}
		limits, _ := raw.(map[string]any)
		legible := make(map[string]bool)
		for _, slot := range []string{"primary", "secondary"} {
			if raw, named := limits[slot+"_window"]; named {
				legible[slot] = raw == nil || readSlot(raw, slot, family)
			}
		}
		coverage.slots[family] = legible
	}
	read(doc, "")
	rows, listed := doc["additional_rate_limits"].([]any)
	coverage.broken = !listed && doc["additional_rate_limits"] != nil
	for _, item := range rows {
		row, _ := item.(map[string]any)
		name, _ := row["limit_name"].(string)
		if name == "" {
			name, _ = row["metered_feature"].(string)
		}
		family := familyKey(name)
		switch {
		case name == "":
			coverage.broken = true // the row can be any family's
		case family == "":
			// A limit no window can name.
		case coverage.slots[family] != nil:
			// Two rows of one family: neither can be told right.
			coverage.slots[family] = map[string]bool{}
			out = slices.DeleteFunc(out, func(w Window) bool { return w.Family == family })
		default:
			read(row, family)
		}
	}
	coverage.listed = listed && !coverage.broken
	says := len(out) > 0
	for family := range coverage.slots {
		says = says || coverage.covers(Window{Family: family})
	}
	return out, coverage, says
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

// ExtraAmounts keeps Claude's units, hundredths of the currency.
// These figures never participate in permission or routing decisions.
type ExtraAmounts struct {
	Currency     string  `json:"currency"`
	MonthlyLimit float64 `json:"monthly_limit"`
	UsedCredits  float64 `json:"used_credits"`
	Remaining    float64 `json:"remaining"`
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
	var a ExtraAmounts
	if json.Unmarshal(m["currency"], &a.Currency) != nil || !currencyCode.MatchString(a.Currency) {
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
	r.amounts = extraAmounts(m)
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
