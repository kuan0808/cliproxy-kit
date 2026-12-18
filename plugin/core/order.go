package core

import (
	"fmt"
	"maps"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// The account order (docs/architecture.md, "Account order"): the policy's account_order ranks a
// provider's equally ready offered accounts, and only those. Every account that is not ready,
// rests or cannot serve keeps its place after them in the default order, so the order never
// offers, adds, retries, stops or crosses anything: it only says which ready account comes first.
// A provider the policy leaves out ranks as it always has, and its rows say nothing of an order.

// Methods of an account order (reason_params.order_by).
const (
	OrderResetFirst = "reset_first" // the earliest reset of the limit the account would use first
	OrderMostLeft   = "most_left"   // the most left of the account's tightest limit
	OrderListed     = "listed"      // the policy's list of account references
)

// Why a ready row keeps the default order under a method that cannot place it
// (reason_params.order_fallback).
const (
	OrderIncomparable = "incomparable"        // most_left: the ready accounts' limits differ
	OrderUnlisted     = "unlisted"            // listed: its account is not on the list
	OrderUnverified   = "identity_unverified" // listed: no verified reference, so the list cannot place it
)

// WarnUnknownReference is a listed reference that matches no verified account the proxy holds of
// its provider: the order skips it.
const WarnUnknownReference = "unknown_reference"

// orderNote is how the account order placed a ready row.
type orderNote struct {
	by, fallback string
	listed       int       // its place on the list, from 1; 0 when the list does not place it
	left         float64   // most_left: the fraction left of its tightest limit
	leftKind     string    // that limit
	tie          string    // the row before has its deciding value: "reset" when the reset decided, else "id"
	reset        time.Time // the reset the default order compared, which most_left names on a tie
	resetUnknown bool      // ranked by reset with none known, it comes after a row so ranked that has one
}

// orderReadyLocked ranks the ready head of a default-ordered offer by the provider's account
// order, in place. The head is every account that can serve, does not rest and has its quota
// read and above the floor (Tier 1); the rows after it keep their order.
func (s *State) orderReadyLocked(out []Ranked, model string, now time.Time) {
	n := 0
	for n < len(out) && out[n].Tier == 1 && !out[n].Resting && !out[n].Blocked {
		n++
	}
	if n == 0 {
		return
	}
	head := out[:n]
	provider := head[0].provider
	for _, r := range head {
		if r.provider != provider {
			return // a mixed offer has no one provider's order
		}
	}
	order, ok := s.cfg.AccountOrder[provider]
	if !ok {
		return
	}
	notes := make(map[string]*orderNote, n)
	for _, r := range head {
		notes[r.ID] = &orderNote{by: OrderResetFirst}
	}
	switch order.By {
	case OrderMostLeft:
		s.mostLeftLocked(head, notes, model, now)
	case OrderListed:
		s.listedLocked(head, notes, order.Accounts)
	}
	// What decided each row against the one before it: the same value falls to the default order,
	// earliest reset then stable id.
	key := func(r Ranked) string {
		note := notes[r.ID]
		switch {
		case note.listed > 0:
			return "listed:" + strconv.Itoa(note.listed)
		case note.by == OrderMostLeft && note.fallback == "":
			return "left:" + hundredths(note.left)
		}
		return "reset:" + strconv.FormatInt(r.reset.UnixNano(), 10)
	}
	knownReset := false
	for i := range head {
		note := notes[head[i].ID]
		note.by = order.By
		if note.listed == 0 && (note.by != OrderMostLeft || note.fallback != "") {
			note.resetUnknown = knownReset && head[i].reset.IsZero()
			knownReset = knownReset || !head[i].reset.IsZero()
		}
		note.reset = head[i].reset
		if i > 0 && key(head[i]) == key(head[i-1]) {
			note.tie = "reset"
			if head[i].reset.Equal(head[i-1].reset) {
				note.tie = "id"
			}
		}
		head[i].order = note
		switch {
		case note.listed > 0:
			head[i].Reason = "listed in the account order"
		case note.by == OrderMostLeft && note.fallback == "":
			head[i].Reason, head[i].Window = "most quota left", note.leftKind
		}
	}
}

// mostLeftLocked ranks the head by the least left of each account's applicable fresh limits,
// most first. Accounts held to different limits cannot be weighed against each other, so then
// every row keeps the default order and says why.
func (s *State) mostLeftLocked(head []Ranked, notes map[string]*orderNote, model string, now time.Time) {
	var shape string
	for i, r := range head {
		left := s.limitsLocked(r.cred, model, now)
		kinds := slices.Sorted(maps.Keys(left))
		if got := strings.Join(kinds, ","); i == 0 {
			shape = got
		} else if got != shape {
			for _, r := range head {
				notes[r.ID].by, notes[r.ID].fallback = OrderMostLeft, OrderIncomparable
			}
			return
		}
		note := notes[r.ID]
		note.by, note.left = OrderMostLeft, math.Inf(1)
		for _, kind := range kinds {
			if left[kind] < note.left {
				note.left, note.leftKind = left[kind], kind
			}
		}
	}
	sort.SliceStable(head, func(i, j int) bool {
		return math.Round(notes[head[i].ID].left*1e4) > math.Round(notes[head[j].ID].left*1e4)
	})
}

// limitsLocked is what is left of each limit a ready account would draw on for model, as it ranks:
// the all-models week, the 5-hour window and the model's own week when read, and a Codex
// account's other measured limits while fresh.
func (s *State) limitsLocked(c *Cred, model string, now time.Time) map[string]float64 {
	left := map[string]float64{}
	kinds := []string{KindWeekly, KindFiveHour}
	if bucket := ModelBucket(model); bucket != "" && c.Provider == "claude" {
		kinds = append(kinds, bucket)
	}
	if c.Provider == "codex" {
		for kind, w := range c.Windows {
			if !legacyKind(kind) && w.Family == "" && w.DurationSeconds > 0 && w.Slot != "" {
				kinds = append(kinds, kind)
			}
		}
	}
	for _, kind := range kinds {
		if rem, _, present, fresh := s.effective(c, kind, now); present && fresh {
			left[kind] = rem
		}
	}
	return left
}

// listedLocked puts the listed accounts first in the list's order, sign-ins of one account
// together, then the others in the default order. An account with no verified reference stays
// off the list whatever it is: the list names verified accounts only.
func (s *State) listedLocked(head []Ranked, notes map[string]*orderNote, accounts []string) {
	place := make(map[string]int, len(accounts))
	for i, ref := range accounts {
		place[ref] = i + 1
	}
	for _, r := range head {
		note := notes[r.ID]
		switch ref := s.referenceLocked(r.ID); {
		case ref == "":
			note.fallback = OrderUnverified
		case place[ref] == 0:
			note.fallback = OrderUnlisted
		default:
			note.listed = place[ref]
		}
	}
	rank := func(r Ranked) int {
		if p := notes[r.ID].listed; p > 0 {
			return p
		}
		return math.MaxInt
	}
	sort.SliceStable(head, func(i, j int) bool { return rank(head[i]) < rank(head[j]) })
}

// referenceLocked is an account's management reference while its identity is verified and the
// proxy holds it, "" otherwise.
func (s *State) referenceLocked(id string) string {
	if ref := s.servingIDs[id].reference; ref != "" && s.inventory[id].ID != "" {
		return ref
	}
	return ""
}

// orderParams adds to a ready row's parameters how the account order placed it.
func (n *orderNote) params(params map[string]string) {
	params["order_by"] = n.by
	if n.fallback != "" {
		params["order_fallback"] = n.fallback
	}
	if n.listed > 0 {
		params["listed_position"] = strconv.Itoa(n.listed)
	}
	if n.by == OrderMostLeft && n.fallback == "" {
		params["left_percent"] = hundredths(n.left)
		delete(params, "reset_at")
		if !n.reset.IsZero() {
			params["order_reset_at"] = n.reset.UTC().Format(time.RFC3339)
		}
	}
	if n.resetUnknown {
		params["reset"] = "unknown"
	}
	if n.tie != "" {
		params["tie"] = n.tie
	}
}

// hundredths is a fraction as a percentage to two places at most, as the floor compares it.
func hundredths(fraction float64) string {
	return strconv.FormatFloat(math.Round(fraction*1e4)/100, 'f', -1, 64)
}

// OrderWarnings are the listed references of order that match no verified account the proxy
// holds of their provider, each by its place: policy.account_order[i].accounts[j], where i counts
// the providers in name order, as the effective policy lists them.
func (s *State) OrderWarnings(order map[string]policy.Order) []*policy.Problem {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.orderWarningsLocked(order, "")
}

// orderWarningsLocked is OrderWarnings, for one provider only unless provider is "".
func (s *State) orderWarningsLocked(order map[string]policy.Order, provider string) []*policy.Problem {
	var out []*policy.Problem
	for i, p := range slices.Sorted(maps.Keys(order)) {
		if order[p].By != OrderListed || provider != "" && p != provider {
			continue
		}
		known := map[string]bool{}
		for id, info := range s.inventory {
			if strings.EqualFold(info.Provider, p) {
				if ref := s.referenceLocked(id); ref != "" {
					known[ref] = true
				}
			}
		}
		for j, ref := range order[p].Accounts {
			if !known[ref] {
				out = append(out, &policy.Problem{Path: fmt.Sprintf("policy.account_order[%d].accounts[%d]", i, j), Code: WarnUnknownReference})
			}
		}
	}
	return out
}
