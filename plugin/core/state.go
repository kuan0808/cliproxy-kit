// Package core holds quota-pilot's routing state and decisions. It has no cgo and no I/O, so
// every rule here is unit-tested with an injected clock.
package core

import (
	"encoding/json"
	"maps"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

const (
	// bindingTTL keeps a thread on its account across long pauses and resumed sessions.
	bindingTTL = 24 * time.Hour
	sessionTTL = 24 * time.Hour
	routeTTL   = 24 * time.Hour
	// choiceTTL keeps an account or a route the user chose for as long as Claude Code keeps a
	// session to resume (30 days by default); what the proxy chose itself lasts a day unused.
	choiceTTL = 30 * 24 * time.Hour
	// traceTTL bounds how long a request's thread marker waits for its usage record.
	traceTTL    = time.Hour
	activeAfter = time.Hour
	idleAfter   = 15 * time.Minute
	maxAcks     = 50
	agentMarker = ":agent:"
)

// Config pairs the effective settings with the status of the latest delivery.
// A rejected reload changes the status but keeps the last good settings, the
// choice of accounts and the payer rules apart (RejectConfig).
type Config struct {
	Policy policy.Status
	// Effective holds the last good settings for the editor, payer rules included while a rejected
	// reload suspends them and the choice of accounts that counts, so a save from the editor never
	// drops a rule or a choice the owner kept. Before the first good load they are the shipped ones.
	Effective *policy.Effective
	// Rejected is the policy a rejected reload delivered, as the editor can hold it (policy.draft);
	// nil when the editor cannot hold all of it, or when the latest load was accepted.
	Rejected               json.RawMessage
	MinFiveHourLeftPercent float64
	IdlePollMinutes        int
	ContextLengths         map[string]int
	// Recovery times the retry and rests (retry.go, rest.go); nil runs the shipped values. A
	// change applies to the timers that start after it: a running one keeps its deadline.
	Recovery *policy.Recovery
	// ClaudeExtraUsage are the active policy's payer rules. Both permissions require a
	// qualified main pick (extra.go). A rejected reload suspends them (RejectConfig).
	ClaudeExtraUsage []policy.PayerRule
	// AccountOrder orders a provider's equally ready accounts (order.go); a provider it leaves out
	// keeps the default order, the earliest reset first, with no word of it on the rows.
	AccountOrder map[string]policy.Order
	// AccountsInUse is each provider's choice of accounts (accounts.go); a provider it leaves out uses
	// all of them. A rejected reload replaces it when that part of the file reads by itself.
	AccountsInUse map[string]policy.AccountsInUse
	// AccountsUnread says that every account is used only because no choice could be read since start.
	AccountsUnread bool
	// Switching times the voluntary moves and the 5-hour exception; nil runs the shipped values.
	Switching *policy.Switching
	// ReplacementOrder is the active policy's fallback_map: each source's own order (replacement.go).
	ReplacementOrder map[string][]policy.Target
	Transfer         string
}

var shipped = policy.Defaults().Effective

// Normalized fills defaults and drops invalid values.
func (c Config) Normalized() Config {
	if c.MinFiveHourLeftPercent <= 0 || c.MinFiveHourLeftPercent >= 100 {
		c.MinFiveHourLeftPercent = shipped.MinFiveHourLeftPercent
	}
	if c.IdlePollMinutes <= 0 {
		c.IdlePollMinutes = shipped.IdlePollMinutes
	}
	if c.Transfer == "" {
		c.Transfer = shipped.Transfer.Mode
	}
	if c.ContextLengths == nil {
		c.ContextLengths = map[string]int{}
	}
	r := shipped.Recovery
	if c.Recovery != nil {
		r = *c.Recovery
	}
	c.Recovery = &r
	sw := shipped.Switching
	if c.Switching != nil {
		sw = *c.Switching
	}
	c.Switching = &sw
	return c
}

// refillSoon is how close to its reset a 5-hour window under the floor counts as refilled for a
// new session, the reset itself included; zero turns the exception off.
func (c Config) refillSoon() time.Duration {
	return time.Duration(c.Switching.RefillSoonMinutes) * time.Minute
}

// moveAfterIdle is how long a session rests unused before it may move off an account that is now
// low, and returnAfterIdle before an automatic model route goes back to what it stood in for:
// by default a prompt cache's life (Claude's 1-hour TTL), past which the move rewrites nothing
// that would have lasted. Zero turns the move off.
func (c Config) moveAfterIdle() time.Duration {
	return time.Duration(c.Switching.MoveAfterIdleHours) * time.Hour
}

func (c Config) returnAfterIdle() time.Duration {
	return time.Duration(c.Switching.ReturnAfterIdleHours) * time.Hour
}

// staleAfter is how old a window may be before it no longer counts for ranking.
func (c Config) staleAfter() time.Duration {
	return time.Duration(2*c.IdlePollMinutes+5) * time.Minute
}

// Timing is what the polling interval sets beside the interval itself, for an editor to show a
// draft's effect in the plugin's own terms: how old a reading may get before it no longer ranks,
// and how long the proxy may go without a request before reading pauses.
type Timing struct {
	StaleAfterMinutes int `json:"stale_after_minutes"`
	IdlePauseMinutes  int `json:"idle_pause_minutes"`
}

func (c Config) Timing() Timing {
	return Timing{int(c.staleAfter() / time.Minute), int(idleAfter / time.Minute)}
}

// Cred is one upstream credential.
type Cred struct {
	ID       string
	Index    string
	Provider string
	Email    string
	Disabled bool
	// Unavailable is the host's aggregate over the credential's models: set only while every model
	// that has a state there is unavailable (cooling down or disabled). It says nothing about any
	// one model, so it never blocks on its own.
	Unavailable    bool
	NextRetryAfter time.Time
	Windows        map[string]Window
	// ruledOut holds the window kinds the provider's last readable usage answer said the
	// account does not have. A newer word can overrule it: ask absent or absences.
	ruledOut map[string]bool
	// Plan is the subscription, e.g. Max 20x or Pro 200; "" until a poll has read it.
	Plan string
	// refusedAt is when the account last turned a request away while read as used up; a request
	// it answers clears it. Kept in memory: after a restart one more refusal says it again.
	refusedAt time.Time
	// startedOver is when a window's use last fell back without a new period: what a plan change
	// does, so the plan is read again. In memory only.
	startedOver time.Time
	// tracks apply the window rules (window.go) to each window kind's readings, and planAt is when
	// the plan last changed. In memory only: after a restart they start from the windows kept.
	tracks map[string]*track[Window]
	planAt time.Time
	// health is its failure moments and rest (rest.go). In memory only.
	health health
	// credits is what its last Codex usage reading said of its credits, read at creditsAt, and
	// readFailure why its last quota read failed, "" after one that worked. In memory only, so the
	// balance never lands on disk.
	credits      Credits
	creditsAt    time.Time
	creditsStale bool
	coverage     *pollCoverage
	words        map[string]limitWord // by wordKeys
	pollAt       time.Time            // request time of the most recent readable usage answer
	readFailure  string
	readStatus   int // the HTTP status of that failure, 0 for none
	// Keep the qualifying fall so TakeCooldownClears can recheck its age and window at dispatch.
	resetInPlace *Window
	// extra is what its last Claude usage reading said of extra usage, in categories only
	// (claudeExtraUsage), with no code before one, read at extraAt. failedReadAt is when a read of
	// this sign-in last failed, which outdates its own reading; outdatedAt when the plan last changed
	// or the account last turned a request away for quota, on any sign-in of the seat, which outdates
	// any reading of the seat made before it. In memory only, so a restart forgets them.
	extra        extraReading
	extraAt      time.Time
	failedReadAt time.Time
	outdatedAt   time.Time
}

// CredInfo is the inventory the host reports for a credential.
type CredInfo struct {
	ID, Index, Provider, Email, ProjectID string
	Disabled, Unavailable                 bool
	NextRetryAfter                        time.Time
}

// Binding records the credential chosen to serve a conversation thread (a main session, a
// subagent or a fork), separately from its upstream message thread's owner in ThreadAuth.
type Binding struct {
	AuthID   string    `json:"auth_id"`
	Reason   string    `json:"reason"`
	LastUsed time.Time `json:"last_used"`
	// At is when the request that set it was sent: a request sent earlier that answers later
	// cannot take the binding back.
	At time.Time `json:"at,omitzero"`
	// Kind and Cause say why the thread came to this account, as its switch record does.
	Kind  string `json:"kind,omitempty"`
	Cause *Cause `json:"cause,omitempty"`
	// ThreadAuth is the account the session's Claude message thread lives on: the one that last
	// answered a request carrying it. A switch or a move leaves it behind (threadStaysLocked).
	// A move without a recorded owner leaves the thread owner unknown.
	ThreadAuth string `json:"thread_auth,omitempty"`
	// extra marks a binding the extra usage preference placed (extra.go): its origin, for as long as
	// the session stays on the account. confirmed holds the models of the requests the baseline's own
	// unbound order then chose this account for. In memory only: Export leaves such a binding out.
	extra        bool
	manualOrigin bool
	confirmed    map[string]bool
}

// Route sends a session's requests to another model: the band's choice, or the proxy's own by the
// fallback map (Auto). From is the model it stands in for, when it stands in for that model alone
// (a fallback within the provider); "" when it takes every request of the session.
type Route struct {
	Provider string    `json:"provider"`
	Model    string    `json:"model"`
	Auto     bool      `json:"auto"`
	From     string    `json:"from,omitempty"`
	At       time.Time `json:"at"`
	// Automatic routes and their verified callers live only in memory.
	episode string
	scope   string
	order   string // effective steps through the selected automatic target
	// unreviewed marks an automatic route the router kept without reviewing it, its reads having
	// failed: Intercept keeps that hold too.
	unreviewed bool
	yielded    bool // the router kept this main turn on the original model for a payer check
}

// ttl is how long a binding lasts unused: one the user chose as long as a session can be resumed.
func (b Binding) ttl() time.Duration {
	if b.Reason == switchedReason {
		return choiceTTL
	}
	return bindingTTL
}

// ttl is how long a route lasts unused: one the user chose as long as a session can be resumed.
func (r Route) ttl() time.Duration {
	if r.Auto {
		return routeTTL
	}
	return choiceTTL
}

// Usage is the part of an upstream usage record the core needs.
type Usage struct {
	// RequestID is the host's id of the execution the record tells of, by which a record handed
	// over again is known; never kept beyond memory.
	RequestID      string
	Provider       string
	Executor       string // the host's executor that ran the attempt, "" when it did not say
	Model          string
	ResponseModel  string // the model the response itself named, "" when it named none
	SessionID      string
	ParentID       string
	TraceID        string
	SelectionID    string // the host's id of the pick that chose the account
	AuthID         string
	AuthIndex      string
	Failed         bool
	StatusCode     int
	RequestedAt    time.Time
	Input, Output  int64
	Reasoning      int64 // reasoning tokens, inside Output or beside it as the provider counts them
	CacheRead      int64
	CacheCreation  int64
	ResponseHeader http.Header
	TierAsked      string // the service tier the client asked for, as the host read it; "auto" for none
	TierServed     string // the service tier the provider reported serving it at; "" when it did not say
	ClientKey      string // the client key the proxy accepted the request with
	// Scope is the caller scope of the principal the host accepted the request from, derived from
	// that principal for the record and never kept; "" when the host's own access check did not
	// accept it.
	Scope string
	// ErrorText is a failed attempt's error, read to classify it and never kept; Latency how long
	// the attempt waited; TTFT its time to the first response, 0 when none came.
	ErrorText string
	Latency   time.Duration
	TTFT      time.Duration
}

type session struct {
	// Read-only reminders live and expire with the verified session.
	reminders        map[reminderKey]reminderEpisode
	reminderSequence uint64
	offer            *mappedOffer
	Provider         string
	Model            string
	ServedAuth       string
	LastMainAt       time.Time
	LastSeen         time.Time
	Totals           Tokens
	Last             Tokens
	LastSwitch       *Switch
	RequestedModel   string
	RouteNote        string
	LastCommandAt    time.Time
	// Client is the key whose request it first served (see clientID, "" for none, on a proxy
	// without api-keys), once Owned: only that key's band commands it.
	Client string
	Owned  bool
	// Principal is the caller scope of the session's owner, verified by a correlated main success
	// under the owner's key (verifyPrincipalLocked). In memory only: never written or shown.
	Principal string
	// RoutedModel is the model its last main turn was picked for, which the proxy's picks name (an
	// alias as the client named it, a route's model); Model is the one the executor ran.
	RoutedModel string
	// Generation advances whenever where its next turn goes changes: a move, a switch, a route;
	// GenerationAt is when it last did, in memory only. A record sent before says nothing of now.
	Generation   uint64
	GenerationAt time.Time
	// RetryOutcome is its last retry episode that kept it on its account (retry.go). In memory only.
	RetryOutcome *RetryOutcome
	// extraPick is what its last main pick made of the extra usage preference. In memory only.
	extraPick    *SessionExtra
	extraRequest *execution // joined request behind extraPick, for the owner's band only
	// A failed request can contest the selector without changing ownership.
	selectorScope     string
	selectorContested bool
	// servedScope is the caller scope its first success was served under, once scopeSeen; ambiguous
	// marks one also served under another key or scope, or under none, which no principal reads or
	// commands (owned.go), for its life: it alone is saved. The rest, and commands, the
	// owned-session commands it took to answer each again, live in memory only.
	servedScope          string
	scopeSeen, ambiguous bool
	commands             []ownedCommand
}

// Tokens are summed or single-request token counts of a session's main thread.
type Tokens struct {
	Input         int64     `json:"input"`
	Output        int64     `json:"output"`
	CacheRead     int64     `json:"cache_read"`
	CacheCreation int64     `json:"cache_creation"`
	At            time.Time `json:"at,omitempty"`
}

// size is the conversation as the reply that reported these tokens left it.
func (t Tokens) size() int {
	return int(t.Input + t.CacheRead + t.CacheCreation + t.Output)
}

// Switch records a change to the main conversation's account.
type Switch struct {
	From  string    `json:"from"`
	To    string    `json:"to"`
	At    time.Time `json:"at"`
	Kind  string    `json:"kind,omitempty"`
	Cause *Cause    `json:"cause,omitempty"`
}

// Move kinds: why a session left an account.
const (
	MoveUser    = "user"     // the user switched it
	MoveQuota   = "quota"    // the account was used up and refused a request
	MoveIdle    = "idle"     // the account ran low while the session was idle past its cache
	MoveGone    = "gone"     // the account was removed or disabled
	MoveSignIn  = "sign-in"  // the account refused its sign-in
	MoveModel   = "model"    // the account does not serve the model
	MoveLeftOut = "left-out" // the proxy left it out: after the account's recent refusal (its cause), or for no failure seen
	MoveFailed  = "failed"   // it failed
	MoveRest    = "rest"     // it kept failing, and rests
	MoveHung    = "hung"     // a pick skipped it: its retry after a hang got no answer
	MoveChoice  = "choice"   // the account is not in use any more (accounts.go)
)

// Cause is what quota-pilot saw of why a session left an account; only what it has evidence of.
type Cause struct {
	Kind   string `json:"kind,omitempty"`    // the failure's kind
	Status int    `json:"status,omitempty"`  // its HTTP status, 0 for none
	WaitMs int64  `json:"wait_ms,omitempty"` // how long it waited
	Count  int    `json:"count,omitempty"`   // failures of that kind in a row before the session left
	// Reason is a quota or idle move's reading ("weekly quota used up"), a gone account's
	// "removed" or "disabled", or "not in use" for one the choice leaves out.
	Reason string `json:"reason,omitempty"`
	Model  string `json:"model,omitempty"` // a model move's model
	// Until is when a rest move's account is tried again.
	Until time.Time `json:"until,omitzero"`
	// Retries is how many retries of the account ran before the session left it, and LastRetry how
	// the last one failed. Answered, on a retry, says it had begun answering (a time to first
	// response, not a hang) before it failed.
	Retries   int    `json:"retries,omitempty"`
	LastRetry *Cause `json:"last_retry,omitempty"`
	Answered  bool   `json:"answered,omitempty"`
}

type pickIDs int

const (
	pickIDsUnknown pickIDs = iota
	pickIDsMissing
	pickIDsCarried
)

// leaving is why a pick did not answer a binding's account for a model: a move kind and reason.
type leaving struct{ kind, reason string }

// State is the plugin's whole routing state.
type State struct {
	mu       sync.Mutex
	cfg      Config
	now      func() time.Time
	bootID   string
	sequence uint64
	loads    uint64 // SetConfig and RejectConfig calls: the host's deliveries of the settings
	creds    map[string]*Cred
	// bindings are keyed by provider + "|" + canonical thread id.
	bindings map[string]*Binding
	sessions map[string]*session // keyed by root session id
	routes   map[string]Route    // keyed by root session id
	// traces describe inbound requests by id until their usage record arrives, so the record can
	// tell a conversation turn from a side request of the same session; and, once an attempt
	// answered one, what answered it, so a tool's own record is told from another attempt.
	traces map[string]trace
	// connections are the clients' WebSockets a Codex compact ran on, by the trace their frames share
	// (connection.go). In memory only.
	connections map[string]*connection
	// selections are the picks WebSocket frames ran on, each to its frame's key in traces.
	selections map[string]string
	// provisional holds the local automatic replacements chosen for qualified main turns, until a
	// turn one served succeeds. In memory only.
	provisional map[provisionalKey]provisional
	// executions are what Intercept read of each execution, by the host's request id, for the picks
	// that join them (extra.go). In memory only.
	executions map[string]*execution
	// selectors name caller scopes verified by successful Claude main turns (selector.go).
	selectors *Selectors
	// taken are the host's ids of the usage records lately taken, so one handed over again is not
	// counted twice: in memory only, the oldest let go (takenLocked).
	taken     map[string]struct{}
	takenRing []string
	takenNext int
	// displaced holds, by binding key, the models for which the bound account was not offered at
	// the last pick, with why: it cannot serve them, so the next success of that model elsewhere
	// takes the binding over. By model, as a request beside the conversation on another model may
	// still be served there.
	displaced map[string]map[string]leaving
	// failures holds, by binding key and model, the bound account's failure since its last success
	// there: why the session may leave it. In memory only.
	failures map[string]map[string]*Cause
	// listed is, per account and model, when a pick last listed it, and failedAt when it last
	// failed on any model: a pick lists only the accounts the proxy would serve the model with now,
	// and any failure may cool an account, so only a listing since the failure says it can take the
	// model. In memory only.
	listed   map[string]map[string]time.Time
	failedAt map[string]time.Time
	// refusals holds, per account, its last refusal: a failure with a status that is the account's,
	// not the request's, from any session, until a request sent after it succeeds there. The proxy
	// cools an account after one, so a recent one is why the proxy left the account out of a pick.
	// In memory only.
	refusals map[string]refusal
	// registry is host.auth.models' last answer, by account: the models each serves. Nil until
	// read. In memory only.
	registry map[string]Registered
	// registryUnread: the last refresh got no host.auth.models answer, so registry is empty.
	registryUnread bool
	// A pick can add a credential without proving inventory membership.
	inventory     map[string]CredInfo
	projects      map[string]ProjectQuota
	projectNumber int
	projectAccess map[string]*ProjectAccess
	// The retry rule (retry.go), by binding and model: the episodes running; the bindings marked
	// `hung`, whose account a pick skips; when a pick last answered another account (the takeover
	// boundary); when a pick last answered the bound account with no record of that attempt yet.
	// In memory only.
	episodes  map[episodeKey]*episode
	hung      map[episodeKey]bool
	elsewhere map[episodeKey]time.Time
	inflight  map[episodeKey]time.Time
	// pickIDs says whether a pick has carried its request's id since the start, which no pick of a
	// proxy before 8.1 does. Without one no pick can use a payer rule (extra.go).
	pickIDs pickIDs
	// recorded is closed at each usage record and made anew: a pick waiting for one wakes.
	recorded     chan struct{}
	log          []LogEntry // usage log lines not yet written to disk
	acks         []Ack
	lastActivity time.Time
	lastPoll     time.Time
	dirty        bool
	// lastError is the plugin's own last error, and lastErrorAt when it happened; a read that works
	// again clears the error it left (ClearError).
	lastError   string
	lastErrorAt time.Time
	// inventoryLoaded is false until the host's credential list arrived; until then a
	// provider is never reported as used up, because unseen credentials may still serve.
	inventoryLoaded bool
	// inventoryAt is when the host's list was last read: an automatic takeover, which acts on every
	// account of a provider being used up, waits for a fresh one.
	inventoryAt time.Time
	// identities name the provider account behind each credential read, kept past its removal.
	identities map[string]Identity
	servingIDs map[string]servingIdentity
	// clients are the client keys the proxy accepted, by hash, with when each was last used.
	clients map[string]time.Time
	// keyedAt is when the newest request that came with a key was sent: one without a key sent
	// before it, answered late, does not open the proxy again (see noteClientLocked).
	keyedAt time.Time
}

// New creates an empty state. now may be nil for the wall clock.
func New(bootID string, now func() time.Time) *State {
	if now == nil {
		now = time.Now
	}
	return &State{
		cfg:         Config{}.Normalized(),
		now:         now,
		bootID:      bootID,
		creds:       map[string]*Cred{},
		bindings:    map[string]*Binding{},
		sessions:    map[string]*session{},
		routes:      map[string]Route{},
		traces:      map[string]trace{},
		connections: map[string]*connection{},
		selections:  map[string]string{},
		provisional: map[provisionalKey]provisional{},
		executions:  map[string]*execution{},
		selectors:   NewSelectors(),
		taken:       map[string]struct{}{},
		displaced:   map[string]map[string]leaving{},
		failures:    map[string]map[string]*Cause{},
		listed:      map[string]map[string]time.Time{},
		failedAt:    map[string]time.Time{},
		refusals:    map[string]refusal{},
		episodes:    map[episodeKey]*episode{},
		hung:        map[episodeKey]bool{},
		elsewhere:   map[episodeKey]time.Time{},
		inflight:    map[episodeKey]time.Time{},
		recorded:    make(chan struct{}),
		identities:  map[string]Identity{},
		servingIDs:  map[string]servingIdentity{},
		clients:     map[string]time.Time{},
	}
}

const settingsRejected = "settings rejected: "

// SetConfig replaces the configuration.
func (s *State) SetConfig(cfg Config) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loads++
	before := s.cfg.reminderThreshold()
	s.cfg = cfg.Normalized()
	for _, sess := range s.sessions {
		q := sess.offer
		if q == nil || q.Status != "pending" && q.Status != "accepted" {
			continue
		}
		switch {
		case q.Status == "pending" && s.cfg.Transfer != TransferSuggest:
			q.Status, q.Reason = "expired", "transfer_"+s.cfg.Transfer
		case q.revision != s.cfg.offerRevision(q.Source, &q.FallbackOffer) && q.Status == "accepted":
			q.Status, q.Reason = "ended", OfferRuleChanged
		case q.revision != s.cfg.offerRevision(q.Source, &q.FallbackOffer):
			q.Status, q.Reason = "expired", OfferRuleChanged
		}
	}
	if before != s.cfg.reminderThreshold() {
		for _, sess := range s.sessions {
			sess.reminders = nil
		}
	}
	s.revalidateChoicesLocked()
	s.cfg.Policy.Load = s.loads
	s.clearErrorLocked(settingsRejected)
	s.dirty = true
}

// RejectConfig records what the host delivered without changing the last good
// settings. Before the first good load, only the basic safe defaults apply.
// Which accounts are used is the exception: accounts, the rejected file's own
// choice, counts at once. Nil when the file does not tell it: the last choice
// read stays, and without one every account is used and AccountsUnread says so.
func (s *State) RejectConfig(status policy.Status, problem *policy.Problem, rejected json.RawMessage, accounts map[string]policy.AccountsInUse) {
	s.mu.Lock()
	defer s.mu.Unlock()
	effective := shipped
	if s.cfg.Effective != nil {
		effective = *s.cfg.Effective
	}
	if accounts != nil {
		s.cfg.AccountsInUse, s.cfg.AccountsUnread = accounts, false
		// The editor falls back to Effective, and a save from it must not undo the choice.
		effective.AccountsInUse = accounts
	} else if s.loads == 0 {
		s.cfg.AccountsUnread = true
	}
	s.cfg.Effective = &effective
	status.Digest = s.cfg.Policy.Digest
	status.Rejection = problem
	s.loads++
	status.Load = s.loads
	s.cfg.Policy = status
	s.cfg.Rejected = rejected
	// The rejected file may have meant to revoke a rule: no rule runs on a revision the latest
	// settings no longer state, until a valid load says which rules hold.
	s.cfg.ClaudeExtraUsage = nil
	s.revalidateChoicesLocked()
	s.noteErrorLocked(settingsRejected + problem.Error())
}

// Config returns the current configuration.
func (s *State) Config() Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg
}

// PollCompleted records the origin of the next background interval.
func (s *State) PollCompleted() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastPoll = s.now()
}

func (s *State) PollDue() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	return s.lastPoll.IsZero() || (!s.lastActivity.IsZero() && now.Sub(s.lastActivity) <= idleAfter && now.Sub(s.lastPoll) >= time.Duration(s.cfg.IdlePollMinutes)*time.Minute)
}

// Idle reports whether no request activity happened for a while; background work pauses then.
func (s *State) Idle() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastActivity.IsZero() || s.now().Sub(s.lastActivity) > idleAfter
}

// TakeDirty reports and clears whether the state changed since the last call, so it is saved.
func (s *State) TakeDirty() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	d := s.dirty
	s.dirty = false
	return d
}

// NoteError keeps the last internal error for the snapshot.
func (s *State) NoteError(msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.noteErrorLocked(msg)
}

func (s *State) noteErrorLocked(msg string) {
	s.lastError, s.lastErrorAt = msg, s.now()
	s.dirty = true
}

// ClearError drops the last error when it is the one a read named by prefix left, now that the read
// worked: an old error no longer reads as a current one.
func (s *State) ClearError(prefix string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clearErrorLocked(prefix)
}

func (s *State) clearErrorLocked(prefix string) {
	if s.lastError != "" && strings.HasPrefix(s.lastError, prefix) {
		s.lastError, s.lastErrorAt = "", time.Time{}
		s.dirty = true
	}
}

// Persisted is the part of the state that survives a proxy restart.
type Persisted struct {
	SchemaVersion int                `json:"schema_version"`
	Bindings      map[string]Binding `json:"bindings"`
	Routes        map[string]Route   `json:"routes"`
	// Sessions keep which account and model each session was last served on, so a restart does
	// not leave the band guessing until the session's next reply.
	Sessions map[string]SavedSession `json:"sessions,omitempty"`
	// Accounts keep the quota last read, each window with when it was read, so a restart does not
	// leave routing, the band and the report without it until the next reading: a used-up account
	// stays out of new sessions, and a reading grown old counts as stale as it would have.
	Accounts map[string]SavedAccount `json:"accounts,omitempty"`
	// Identities name the provider account behind each credential read, removed ones included, so
	// the report counts an account logged in again under a new credential as one account.
	Identities map[string]Identity `json:"identities,omitempty"`
	// Clients are the client keys the proxy accepted (see clientID), with when each was last used,
	// and KeyedAt when the newest request with a key was sent (see State.keyedAt).
	Clients map[string]time.Time `json:"clients,omitempty"`
	KeyedAt time.Time            `json:"keyed_at,omitzero"`
	// Selectors is the caller association of the payer rules' selectors (selector.go).
	Selectors *SavedSelectors `json:"selectors,omitempty"`
}

// Identity is the provider account a credential logs in to, and when that was last read.
type Identity struct {
	Account string    `json:"account"`
	Seen    time.Time `json:"seen"`
	// Reference is the account reference last verified for this credential, and Label the masked name
	// it had then. They outlive a failed read, a disabled or removed account and a restart, so the
	// choice of accounts (accounts.go) knows an account before it is verified again. Only that choice
	// goes by them: everything else asks for a current identity (referenceLocked).
	Reference string `json:"reference,omitempty"`
	Label     string `json:"label,omitempty"`
}

// identityTTL is how long the identity of a credential no longer read is kept: as long as the log.
const identityTTL = 100 * 24 * time.Hour

// SetIdentity records the provider account a credential logs in to.
func (s *State) SetIdentity(authID, account string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.setIdentityLocked(authID, account, "", true)
}

// SetLoginIdentity ties a host login answer to the inventory entry that requested it.
// It returns the same seat reference used for serving, or "" when sign-ins
// cannot safely share a quota read.
func (s *State) SetLoginIdentity(info CredInfo, account, codexUser string, valid bool) (seat string, accountChanged bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.inventory[info.ID]
	if !ok || current.Provider != info.Provider || current.Index != info.Index || current.Disabled {
		return "", false
	}
	accountChanged = s.setIdentityLocked(info.ID, account, codexUser, valid)
	return s.servingIDs[info.ID].reference, accountChanged
}

func (s *State) setIdentityLocked(authID, account, codexUser string, valid bool) bool {
	delete(s.servingIDs, authID)
	if c := s.creds[authID]; c != nil {
		if canonical := canonicalIdentity(c.Provider, account); canonical != "" {
			account = canonical
			if valid {
				s.servingIDs[authID] = servingID(account, codexUser)
			}
		}
	}
	if authID == "" || account == "" {
		return false
	}
	known := s.identities[authID]
	changed := known.Account != "" && known.Account != account
	if changed {
		known.Reference, known.Label = "", ""
		if c := s.creds[authID]; c != nil {
			c.Windows = map[string]Window{}
			c.ruledOut, c.coverage, c.words, c.tracks, c.resetInPlace = nil, nil, nil, nil, nil
			c.Plan, c.credits, c.creditsAt, c.creditsStale = "", Credits{}, time.Time{}, false
			c.extra, c.extraAt, c.failedReadAt, c.outdatedAt = extraReading{}, time.Time{}, time.Time{}, time.Time{}
			c.pollAt, c.planAt = time.Time{}, time.Time{}
			c.readFailure, c.readStatus = "", 0
		}
	}
	known.Account, known.Seen = account, s.now()
	if reference := s.servingIDs[authID].reference; reference != "" {
		known.Reference, known.Label = reference, s.labelsLocked()[authID]
	}
	s.identities[authID] = known
	s.dirty = true
	return changed
}

// Canonical maps each credential that logs in to the same provider account as another to the one
// the report counts that account under: the credential the host holds, enabled before disabled,
// else the one read last. A credential with no other for its account is left out.
func (s *State) Canonical() map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.canonicalLocked()
}

func (s *State) canonicalLocked() map[string]string {
	byAccount := map[string][]string{}
	for id, ident := range s.identities {
		byAccount[ident.Account] = append(byAccount[ident.Account], id)
	}
	out := map[string]string{}
	for _, ids := range byAccount {
		if len(ids) < 2 {
			continue
		}
		sort.Slice(ids, func(i, j int) bool {
			a, b := ids[i], ids[j]
			if ha, hb := s.creds[a] != nil, s.creds[b] != nil; ha != hb {
				return ha
			}
			if ea, eb := s.creds[a] != nil && !s.creds[a].Disabled, s.creds[b] != nil && !s.creds[b].Disabled; ea != eb {
				return ea
			}
			if sa, sb := s.identities[a].Seen, s.identities[b].Seen; !sa.Equal(sb) {
				return sa.After(sb)
			}
			return a < b
		})
		for _, id := range ids[1:] {
			out[id] = ids[0]
		}
	}
	return out
}

// SavedAccount is the part of an account kept across restarts. The host's inventory, read again
// at the first poll, drops one the proxy no longer holds.
type SavedAccount struct {
	Provider string               `json:"provider"`
	Email    string               `json:"email,omitempty"`
	Plan     string               `json:"plan,omitempty"`
	Windows  map[string]Window    `json:"windows,omitempty"`
	Absent   []string             `json:"absent,omitempty"`
	Words    map[string]limitWord `json:"words,omitempty"`
}

// SavedSession is the part of a session kept across restarts.
type SavedSession struct {
	Dismissal      *SavedDismissal `json:"dismissal,omitempty"`
	Provider       string          `json:"provider,omitempty"`
	Model          string          `json:"model,omitempty"`
	ServedAuth     string          `json:"served_auth,omitempty"`
	RequestedModel string          `json:"requested_model,omitempty"`
	LastMainAt     time.Time       `json:"last_main_at"`
	LastSeen       time.Time       `json:"last_seen"`
	LastSwitch     *Switch         `json:"last_switch,omitempty"`
	Client         string          `json:"client,omitempty"`
	Owned          bool            `json:"owned,omitempty"`
	// Last is its last main turn, so a restart does not leave routing to judge a conversation's
	// size by a continuation that carries only what is new.
	Last        Tokens `json:"last,omitzero"`
	RoutedModel string `json:"routed_model,omitempty"`
	Generation  uint64 `json:"generation,omitempty"`
	// Ambiguous is whether another caller, or none, was also served under it.
	Ambiguous        bool            `json:"ambiguous,omitempty"`
	Reminders        []SavedReminder `json:"reminders,omitempty"`
	ReminderSequence uint64          `json:"reminder_sequence,omitempty"`
}

// Export returns the bindings, routes, sessions and quota readings to save.
func (s *State) Export() Persisted {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := Persisted{SchemaVersion: SchemaVersion, Bindings: map[string]Binding{}, Routes: map[string]Route{}, Sessions: map[string]SavedSession{},
		Accounts: map[string]SavedAccount{}}
	for k, b := range s.bindings {
		if b.extra {
			continue // an extra-derived binding is never restored: the session chooses afresh
		}
		p.Bindings[k] = *b
	}
	for k, r := range s.routes {
		if r.Auto || r.episode != "" {
			continue
		}
		p.Routes[k] = r
	}
	for root, sess := range s.sessions {
		p.Sessions[root] = SavedSession{Provider: sess.Provider, Model: sess.Model, ServedAuth: sess.ServedAuth,
			RequestedModel: sess.RequestedModel, LastMainAt: sess.LastMainAt, LastSeen: sess.LastSeen, LastSwitch: sess.LastSwitch, Client: sess.Client,
			Owned: sess.Owned, Last: sess.Last, RoutedModel: sess.RoutedModel, Generation: sess.Generation, Ambiguous: sess.ambiguous,
			Dismissal: sess.dismissal(), Reminders: s.savedRemindersLocked(sess), ReminderSequence: sess.reminderSequence}
	}
	for id, c := range s.creds {
		if len(c.Windows) == 0 && len(c.ruledOut) == 0 && len(c.words) == 0 && c.Plan == "" {
			continue
		}
		windows := make(map[string]Window, len(c.Windows))
		for kind, w := range c.Windows {
			windows[kind] = w
		}
		var absent []string
		for kind := range c.ruledOut {
			absent = append(absent, kind)
		}
		sort.Strings(absent)
		p.Accounts[id] = SavedAccount{Provider: c.Provider, Email: c.Email, Plan: c.Plan, Windows: windows, Absent: absent, Words: maps.Clone(c.words)}
	}
	p.Identities = map[string]Identity{}
	for id, ident := range s.identities {
		p.Identities[id] = ident
	}
	p.Clients = map[string]time.Time{}
	for h, seen := range s.clients {
		p.Clients[h] = seen
	}
	p.KeyedAt = s.keyedAt
	p.Selectors = s.selectors.saved()
	return p
}

// Import restores saved bindings and routes that have not expired, and the quota last read.
func (s *State) Import(p Persisted) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.SchemaVersion != SchemaVersion {
		return
	}
	now := s.now()
	for k, b := range p.Bindings {
		if b.AuthID != "" && now.Sub(b.LastUsed) <= b.ttl() {
			s.bindings[k] = &b
		}
	}
	for k, r := range p.Routes {
		if r.Auto || r.Provider == "" || r.Model == "" || Observed(r.Provider) {
			continue
		}
		if now.Sub(r.At) <= r.ttl() {
			s.routes[k] = r
		} else {
			s.routeLineLocked(EventRouteEnd, k, r, "expired", "", now)
		}
	}
	chosen := s.chosenLocked()
	for root, saved := range p.Sessions {
		if now.Sub(saved.LastSeen) <= sessionTTL || chosen[root] {
			s.sessions[root] = &session{Provider: saved.Provider, Model: saved.Model, ServedAuth: saved.ServedAuth,
				RequestedModel: saved.RequestedModel, LastMainAt: saved.LastMainAt, LastSeen: saved.LastSeen, LastSwitch: saved.LastSwitch,
				Client: saved.Client, Owned: saved.Owned, Last: saved.Last, RoutedModel: saved.RoutedModel, Generation: saved.Generation,
				ambiguous: saved.Ambiguous, reminderSequence: saved.ReminderSequence}
			s.restoreRemindersLocked(s.sessions[root], saved.Reminders)
			s.sessions[root].restoreDismissal(saved.Dismissal)
		}
	}
	for id, ident := range p.Identities {
		if ident.Account != "" && now.Sub(ident.Seen) <= identityTTL {
			s.identities[id] = ident
		}
	}
	s.keyedAt = p.KeyedAt
	s.selectors.restore(p.Selectors)
	for h, seen := range p.Clients {
		if now.Sub(seen) <= clientTTL {
			s.clients[h] = seen
			// A state saved before the watermark was: the keys' own times stand in for it.
			if p.KeyedAt.IsZero() && h != "" && seen.After(s.keyedAt) {
				s.keyedAt = seen
			}
		}
	}
	for id, saved := range p.Accounts {
		if id == "" || !Supported(saved.Provider) {
			continue
		}
		c := s.credLocked(id, saved.Provider)
		if c.Email == "" {
			c.Email = saved.Email
		}
		if c.Plan == "" {
			c.Plan = saved.Plan
		}
		windows := make([]Window, 0, len(saved.Windows))
		for kind, w := range saved.Windows {
			if !weeklyViewKind(kind) && (w.Kind != kind || w.DurationSeconds <= 0 || w.Remaining < 0 || w.Remaining > 1) {
				continue
			}
			w.Kind = kind
			// A reading dated ahead of the clock (the clock was set back since) is not trusted as
			// fresh: a reading taken now replaces it.
			if w.ObservedAt.After(now.Add(time.Minute)) {
				w.ObservedAt = time.Time{}
			}
			windows = append(windows, w)
		}
		s.mergeWindowsLocked(id, saved.Provider, windows, nil)
		for _, kind := range saved.Absent {
			if _, read := c.Windows[kind]; !read {
				if c.ruledOut == nil {
					c.ruledOut = map[string]bool{}
				}
				c.ruledOut[kind] = true
			}
		}
		for key, l := range saved.Words {
			if l.At.After(now.Add(time.Minute)) {
				l.At = time.Time{}
			}
			c.noteWord(key, l.At, l.Word)
		}
	}
	s.dirty = true
}

// RootSession returns the main-conversation id for a canonical session id.
func RootSession(canonical, parent string) string {
	if parent != "" {
		return rootOnly(parent)
	}
	return rootOnly(canonical)
}

func rootOnly(id string) string {
	if i := strings.Index(id, agentMarker); i >= 0 {
		return id[:i]
	}
	return id
}

// RawSession strips the server's client prefix so the id matches Claude Code's own session id.
func RawSession(root string) string {
	if raw, ok := strings.CutPrefix(root, "claude:"); ok {
		return raw
	}
	return root
}

func rootFromRaw(raw string) string {
	if strings.Contains(raw, ":") {
		return raw
	}
	return "claude:" + raw
}

// InvalidateInventory withholds model verdicts without dropping the ledger or
// bindings while the host reloads its list.
func (s *State) InvalidateInventory() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.inventory = nil
	s.projects = nil
	s.projectAccess = nil
}

// UpdateInventory merges the host's credential list.
func (s *State) UpdateInventory(list []CredInfo) {
	s.mu.Lock()
	defer s.mu.Unlock()
	inventory := make(map[string]CredInfo, len(list))
	for _, info := range list {
		info.Provider = strings.ToLower(info.Provider)
		if _, duplicate := inventory[info.ID]; duplicate || info.ID == "" || info.Provider == "" {
			s.inventory = nil
			s.projects = nil
			s.projectAccess = nil
			return
		}
		inventory[info.ID] = info
	}
	for project, access := range s.projectAccess {
		if !inventory[access.login.ID].SameSignIn(access.login) {
			delete(s.projectAccess, project)
			delete(s.projects, project)
		}
	}
	s.inventory = inventory
	for _, info := range inventory {
		if !Supported(info.Provider) {
			continue
		}
		c := s.credLocked(info.ID, info.Provider)
		if c.Index != info.Index || info.Disabled {
			delete(s.servingIDs, info.ID)
		}
		c.Index, c.Email = info.Index, info.Email
		c.Disabled, c.Unavailable, c.NextRetryAfter = info.Disabled, info.Unavailable, info.NextRetryAfter
	}
	for id := range s.creds {
		if info, ok := s.inventory[id]; !ok || !Supported(info.Provider) {
			delete(s.servingIDs, id)
			delete(s.creds, id)
			delete(s.listed, id)
			delete(s.failedAt, id)
			delete(s.refusals, id)
		}
	}
	s.inventoryLoaded, s.inventoryAt = true, s.now()
	s.dirty = true
}

// memberLocked is the account the host holds under id; nil once the host's list, read, does not
// name it: a late record of a removed account is history, not an account again.
func (s *State) memberLocked(id, provider string) *Cred {
	c := s.creds[id]
	if id == "" || s.inventoryLoaded && (c == nil || provider != "" && !strings.EqualFold(c.Provider, provider)) {
		return nil
	}
	return s.credLocked(id, provider)
}

func (s *State) credLocked(id, provider string) *Cred {
	provider = strings.ToLower(provider)
	c := s.creds[id]
	if c != nil && provider != "" && c.Provider != "" && c.Provider != provider {
		delete(s.identities, id)
		delete(s.servingIDs, id)
		c = nil
	}
	if c == nil {
		c = &Cred{ID: id, Windows: map[string]Window{}}
		s.creds[id] = c
	}
	if provider != "" {
		c.Provider = provider
	}
	return c
}

// SetPlan records a credential's subscription plan.
func (s *State) SetPlan(authID, provider, plan string) {
	s.SetPlanAt(authID, provider, plan, s.now())
}

// SetPlanAt records a plan the account had by at, and tells whether that is a change of plan.
func (s *State) SetPlanAt(authID, provider, plan string, at time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.setPlanLocked(authID, provider, plan, at)
}

func (s *State) setPlanLocked(authID, provider, plan string, at time.Time) (changed bool) {
	if c := s.memberLocked(authID, provider); c != nil && plan != "" && c.Plan != plan {
		if changed = c.Plan != ""; changed {
			// A plan change can start the windows over by any amount: the log says when, for the
			// report's walk.
			c.planChanged(at)
			s.outdatedLocked(c, at)
			s.log = append(s.log, LogEntry{T: at.UnixMilli(), Account: authID, Provider: strings.ToLower(provider), Poll: true, Plan: plan})
		}
		c.Plan = plan
		s.dirty = true
	}
	return changed
}

// outdatedLocked notes on every sign-in of the account what happened on one of them, so that it
// stands when that one leaves the seat.
func (s *State) outdatedLocked(c *Cred, at time.Time) {
	for _, member := range s.sameAccountLocked(c) {
		later(&member.outdatedAt, at)
	}
}

func later(t *time.Time, at time.Time) {
	if at.After(*t) {
		*t = at
	}
}

// invalidate marks stale the limits an answer asked for at at should have told of and did not:
// their last figures stay, and prove nothing more. A newer reading stands.
func (c *Cred) invalidate(at time.Time, lost func(Window) bool) {
	for kind, w := range c.Windows {
		if c.latest(kind).After(at) || !lost(w) {
			continue
		}
		w.Stale = true
		c.Windows[kind] = w
		delete(c.tracks, kind)
		if fall := c.resetInPlace; fall != nil && fall.Kind == kind {
			c.resetInPlace = nil
		}
	}
}

// NoteReadAt dates a failure to the request. A delayed response cannot
// invalidate headers or another poll observed after the request started.
func (s *State) NoteReadAt(authID, failure string, status int, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if at.IsZero() {
		at = s.now()
	}
	if c := s.creds[authID]; c != nil && !at.Before(c.pollAt) {
		c.readFailure, c.readStatus = failure, status
		// A failed read keeps extra usage at its own age, no longer current.
		if failure != "" {
			later(&c.failedReadAt, at)
		}
	}
}

// TakeCooldownClears consumes each pending clear once, even if the evidence has since expired.
func (s *State) TakeCooldownClears() []CredInfo {
	return s.TakeCooldownClearsExcept(nil)
}

// TakeCooldownClearsExcept leaves a reset pending while the same read is
// still checking its plan. A changed plan can invalidate the comparison.
func (s *State) TakeCooldownClearsExcept(pending map[string]bool) []CredInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	var out []CredInfo
	for _, c := range s.creds {
		if pending[c.ID] {
			continue
		}
		for kind := range c.tracks {
			c.settle(kind, now)
		}
		if fall := c.resetInPlace; fall != nil {
			c.resetInPlace = nil
			w := c.Windows[fall.Kind]
			if f := fall.Moved; f != nil {
				s.dirty = true // the saved comparison has been consumed
				if !now.Before(f.Deadline) || w.Remaining < f.Mid || s.accountSpent(c, now) {
					continue
				}
			}
			if !now.Before(w.ObservedAt) && now.Sub(fall.ObservedAt) <= s.cfg.staleAfter() && now.Before(fall.ResetAt) &&
				now.Before(w.ResetAt) && !w.Stale && w.Remaining > 0 &&
				w.Slot == fall.Slot && w.Family == fall.Family && w.DurationSeconds == fall.DurationSeconds &&
				w.ResetAt.Sub(fall.ResetAt).Abs() <= WindowJitter*time.Millisecond {
				out = append(out, CredInfo{ID: c.ID, Provider: c.Provider, Index: c.Index})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Index < out[j].Index })
	return out
}

// A fresh zero on a shared limit can be known through another sign-in.
// If a pending reading prevents joining the limits, check each sign-in.
func (s *State) accountSpent(c *Cred, now time.Time) bool {
	group := s.sameAccountLocked(c)
	if len(group) > 1 {
		if joined := combinedLimits(group, c.Provider, "", now); joined != nil {
			return s.quotaRank(joined, "", now, true).Code == RankUsedUp
		}
	}
	for _, member := range group {
		if s.quotaRank(member, "", now, true).Code == RankUsedUp {
			return true
		}
	}
	return false
}

// AccountInfo is what the usage view shows about one credential.
type AccountInfo struct {
	ID       string    `json:"id"`
	Label    string    `json:"label"`
	Email    string    `json:"-"` // for naming it apart from the others; never sent
	Plan     string    `json:"plan,omitempty"`
	Provider string    `json:"provider"`
	ResetAt  time.Time `json:"reset_at"` // end of the current weekly window; zero when unknown
}

// Account describes a credential for the usage view.
func (s *State) Account(authID string) (AccountInfo, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.creds[authID]
	if c == nil {
		return AccountInfo{}, false
	}
	_, reset, _, _ := s.effective(c, KindWeekly, s.now())
	return AccountInfo{ID: c.ID, Label: s.labelsLocked()[c.ID], Email: c.Email, Plan: c.Plan, Provider: c.Provider, ResetAt: reset}, true
}

// FiveHour tells when an account's 5-hour window resets, zero when none runs or it is not known;
// whether a reading of it is in force; and whether the provider said the account has none (a Codex
// plan with a weekly window only).
func (s *State) FiveHour(authID string) (reset time.Time, present, absent bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.creds[authID]
	if c == nil {
		return time.Time{}, false, false
	}
	_, reset, present, _ = s.effective(c, KindFiveHour, s.now())
	return reset, present, c.absent(KindFiveHour)
}

// Accounts lists a provider's credentials for the usage view, by id.
func (s *State) Accounts(provider string) []AccountInfo {
	s.mu.Lock()
	ids := make([]string, 0, len(s.creds))
	for id, c := range s.creds {
		if c.Provider == provider {
			ids = append(ids, id)
		}
	}
	s.mu.Unlock()
	sort.Strings(ids)
	out := make([]AccountInfo, 0, len(ids))
	for _, id := range ids {
		if info, ok := s.Account(id); ok {
			out = append(out, info)
		}
	}
	return out
}

// Plan returns a credential's known plan, "" when not read yet.
func (s *State) Plan(authID string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c := s.creds[authID]; c != nil {
		return c.Plan
	}
	return ""
}

// MergeWindows stores windows a provider reported in part (response headers) by the window rules.
func (s *State) MergeWindows(authID, provider string, windows []Window) {
	s.mu.Lock()
	defer s.mu.Unlock()
	windows = s.mergeWindowsLocked(authID, provider, windows, nil)
	s.logReadingLocked(authID, provider, windows, s.now())
	s.recoverRemindersLocked(provider, windows)
}

// ReadUsage takes a usage answer limit by limit. One it tells of illegibly or leaves out keeps its
// last figure, no longer current, and costs the others nothing; an explicit null or a replacement
// withdraws one. It tells whether the answer said anything of the limits.
func (s *State) ReadUsage(id, provider string, body []byte, at time.Time) bool {
	if id == "" || !Supported(provider) {
		return false
	}
	windows, coverage, readable := usageWindows(provider, body, at)
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.memberLocked(id, provider)
	if c == nil {
		return false
	}
	// A superseded but readable response is not a provider error.
	if at.Before(c.pollAt) || at.Before(c.planAt) {
		return readable
	}
	c.noteAnswer(coverage, readable, at)
	if !readable {
		c.readFailure, c.readStatus = "unreadable", 0
		c.creditsStale = true
		later(&c.failedReadAt, at)
		c.invalidate(at, func(Window) bool { return true })
		s.dirty = true
		return false
	}
	c.readFailure, c.readStatus = "", 0
	if provider == "codex" {
		s.setPlanLocked(id, provider, CodexPlan(body), at)
		c.credits, c.creditsAt, c.creditsStale = CodexCredits(body), at, false
	} else {
		c.extra, c.extraAt = claudeExtraUsage(body), at
	}
	c.pollAt, c.coverage = at, coverage
	accepted := s.mergeWindowsLocked(id, provider, windows, coverage)
	c.absentAfter(windows, at)
	s.dirty = true
	s.logReadingLocked(id, provider, accepted, at)
	s.recoverRemindersLocked(provider, accepted)
	return true
}

func (s *State) logReadingLocked(authID, provider string, windows []Window, at time.Time) {
	if r, ok := readingOf(windows); authID != "" && ok {
		r.T, r.Account, r.Provider, r.Poll = at.UnixMilli(), authID, strings.ToLower(provider), true
		s.log = append(s.log, r)
	}
}

// mergeWindowsLocked stores what a usage answer read, with its coverage, or what headers or the
// saved state did.
func (s *State) mergeWindowsLocked(authID, provider string, windows []Window, coverage *pollCoverage) []Window {
	c := s.memberLocked(authID, provider)
	if c == nil || len(windows) == 0 {
		return nil
	}
	accepted := make([]Window, 0, len(windows))
	for _, w := range windows {
		if w.Source == "header" && (w.ObservedAt.Before(c.pollAt) || w.ObservedAt.Before(c.planAt)) {
			continue
		}
		if !w.Stale {
			c.noteWord(w.wordKey(), w.ObservedAt, limitRead)
		}
		if w.Slot != "" && !c.placeSlot(&w, coverage == nil || !coverage.covers(w)) {
			continue
		}
		if c.observe(w) {
			accepted = append(accepted, w)
		}
	}
	s.dirty = true
	return accepted
}

// StartedOver tells when a window of the account last started over without a new period, zero when
// none did since the proxy started.
func (s *State) StartedOver(authID string) time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c := s.creds[authID]; c != nil {
		for kind := range c.tracks {
			c.settle(kind, s.now())
		}
		return c.startedOver
	}
	return time.Time{}
}

// Observe records one upstream usage record.
func (s *State) Observe(u Usage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// A pick waiting for this record wakes once the state is unlocked.
	defer func() { close(s.recorded); s.recorded = make(chan struct{}) }()
	// The host hands a record over again when it cannot tell the first delivery was taken.
	if s.takenLocked(u.RequestID) {
		return
	}
	now := s.now()
	s.lastActivity = now
	provider := strings.ToLower(u.Provider)
	// Date headers by request start, as ReadUsage does for polls. A long stream can
	// report late and must not overwrite a newer observation.
	at := u.RequestedAt
	if at.IsZero() || at.After(now) {
		at = now
	}
	// A request with neither a key nor a session may be the host's own, a model call of a plugin.
	if u.ClientKey != "" || u.SessionID != "" {
		s.noteClientLocked(u.ClientKey, at, now)
	}
	if provider == "" {
		if c := s.creds[u.AuthID]; c != nil {
			provider = c.Provider
		}
	}
	supported := Supported(provider)
	// What the client asked, as Intercept saw it; kept until the request succeeds, as each
	// upstream attempt reports apart.
	request := s.traceKeyLocked(u)
	tr, known := s.traces[request]
	root := RootSession(u.SessionID, u.ParentID)
	if known && tr.Served.Account != "" {
		// An attempt already answered the request. The host reports a tool's own tokens (the image
		// model's) in a record beside its attempt's: the same request, session and account, another
		// model, and no response model, as no response named it. Those tokens ran within that attempt.
		if !u.Failed && u.AuthID == tr.Served.Account && root == tr.Served.Root && u.ResponseModel == "" && u.Model != tr.Served.Model {
			s.toolLineLocked(u, provider, root, tr, at)
			return
		}
		// Any other record under an answered request's id is not known to be that request's: the id
		// was used again, so nothing more is told by it.
		delete(s.traces, request)
		tr, known = trace{}, false
	}
	if known && !u.Failed {
		if x := s.executions[tr.Request]; x != nil {
			x.finished = true
		}
		if u.AuthID == "" {
			delete(s.traces, request)
		} else {
			done := tr
			done.Served = servedBy{Account: u.AuthID, Model: u.Model, Root: root}
			s.traces[request] = done
			s.noteTieLocked(tr, u.AuthID, now)
		}
	}
	// The model the pick named, by which every per-model state is kept: the one Intercept saw after
	// routing (an alias as the client named it, a route's model), else the executor's.
	model := u.Model
	if known && tr.Model != "" {
		model = tr.Model
	}
	// What the response itself read of the quota is taken first: a refusal whose own headers say a
	// window is used up is a quota refusal, not a rate limit to retry.
	var windows []Window
	if u.AuthID != "" && supported {
		c := s.memberLocked(u.AuthID, provider)
		if c != nil && u.AuthIndex != "" {
			c.Index = u.AuthIndex
		}
		var bad []Window
		windows, bad = readHeaders(provider, u.ResponseHeader, at)
		if c != nil && len(bad) > 0 && !at.Before(c.pollAt) && !at.Before(c.planAt) {
			c.invalidate(at, func(w Window) bool { return w.among(bad) })
			for _, w := range bad {
				c.noteWord(w.wordKey(), at, limitLost)
			}
			s.dirty = true
		}
		windows = s.mergeWindowsLocked(u.AuthID, provider, windows, nil)
		s.recoverRemindersLocked(provider, windows)
	}
	kind := ""
	switch {
	case !u.Failed || u.AuthID == "":
	case supported:
		kind = s.failedLocked(u, provider, root, model, tr.Compact, at, now)
	default:
		// An account the plugin does not pick: the attempt still tells why it failed.
		kind = ClassifyFailure(Attempt{Status: u.StatusCode, Body: u.ErrorText, TTFT: u.TTFT, Wait: u.Latency, Compact: tr.Compact})
	}
	// The binding the request's pick resolved to: its episode hears of a success on its account.
	if u.SessionID != "" && u.AuthID != "" && supported {
		if key, b := s.boundLocked([]string{provider}, u.SessionID, root); b != nil && b.AuthID == u.AuthID {
			ek := episodeKey{key, modelKey(model)}
			delete(s.inflight, ek)
			if !u.Failed {
				s.episodeSuccessLocked(ek, root, b, u, at, now)
			}
		}
	}
	output, reasoning := allOutput(provider, u.Executor, u.Output, u.Reasoning)
	if u.AuthID != "" {
		r, _ := readingOf(windows)
		r.T, r.Account, r.Provider = at.UnixMilli(), u.AuthID, provider
		// Every line written here is one attempt: what its request asked for, where its
		// interception told, beside the account, provider and model that served it.
		r.Method = AccountingMethod
		if known {
			r.Requested, r.Client, r.Route = tr.Requested, tr.Client, tr.Route
		}
		r.Epoch = s.epochLocked(u.AuthID, at)
		// A refused request (a 429 at 100%) still reads the quota with no tokens run; a stream
		// that broke off after it began ran the tokens it reports, and they count.
		ran := u.Input+output+u.CacheRead+u.CacheCreation > 0
		if c := s.creds[u.AuthID]; supported && c != nil {
			if !u.Failed {
				c.health.succeeded()
				if r, ok := s.refusals[u.AuthID]; ok && !at.Before(r.at) {
					delete(s.refusals, u.AuthID)
				}
			}
			switch {
			case !u.Failed || ran:
				c.refusedAt = time.Time{}
			case u.StatusCode == http.StatusTooManyRequests && s.classifyLocked(c, u.Model, now).Blocked:
				// Turned away for quota: a request-scoped failure (a lost thread, a bad request, a
				// cancel) says nothing of the account.
				c.refusedAt = at
				s.outdatedLocked(c, at)
			}
		}
		// A failed attempt is written once: as its request line when it ran tokens, else as its
		// reading, else as a line of its own that no report's totals count (LogEntry.Counts).
		if u.Failed {
			r.Session, r.Agent, r.Model = RawSession(root), u.SessionID != "" && u.SessionID != root, u.Model
			r.F, r.St, r.W, r.TTFT = kind, u.StatusCode, u.Latency.Milliseconds(), u.TTFT.Milliseconds()
		}
		if u.Failed && !ran {
			r.Poll = true
			s.log = append(s.log, r)
		}
		if !u.Failed || ran {
			r.Session, r.Agent = RawSession(root), u.SessionID != "" && u.SessionID != root
			r.Model, r.TierAsked, r.TierServed = u.Model, u.TierAsked, u.TierServed
			if known {
				r.TierAsked, r.Remote = tr.Tier, tr.Remote
			}
			r.Input = freshInput(provider, u.Input, u.CacheRead, u.CacheCreation)
			r.Output, r.Reasoning, r.CacheRead, r.CacheWrite = output, reasoning, u.CacheRead, u.CacheCreation
			if !u.Failed && u.TTFT > 0 {
				r.TTFT = u.TTFT.Milliseconds()
				// The client's wait, from the request reaching the proxy to this attempt's first
				// response: every attempt before it included. The attempt's own time before its send
				// is not measured, so it is a lower bound.
				if known {
					r.FW = max(0, at.Add(u.TTFT).Sub(tr.At).Milliseconds())
				}
			}
			s.log = append(s.log, r)
		}
	}
	if u.SessionID == "" {
		return
	}
	sess := s.sessionLocked(root, now)
	sess.noteBandScope(u.Scope)
	if u.Failed || u.AuthID == "" {
		return
	}
	if !sess.Owned {
		// The key whose request it first served owns it; one that only failed under its id does not.
		sess.Client, sess.Owned = clientID(u.ClientKey), true
	}
	if !sess.scopeSeen {
		sess.servedScope, sess.scopeSeen = u.Scope, true
	}
	// The scope lives in memory and the owner's key is saved, so a key that is not the owner's
	// also shows after a restart, before the owner's next turn.
	if u.Scope != sess.servedScope || clientID(u.ClientKey) != sess.Client {
		sess.ambiguous = true
		sess.closeChoice(OwnedAmbiguous)
	}
	if known {
		s.verifyPrincipalLocked(sess, tr, u, root, now)
	}
	if supported && !(tr.Identity.compact() && s.switchedElsewhereLocked(provider+"|"+u.SessionID, u.AuthID)) {
		x := s.executions[tr.Request]
		manual := known && x != nil && x.manual
		if !manual || !x.shared && x.root == root && u.SessionID == root && x.placed == u.AuthID &&
			x.model == model && x.model == u.Model && provider == "claude" && x.generation == sess.Generation && !sess.ambiguous &&
			x.identity.Scope == u.Scope && u.Scope == sess.Principal && clientID(u.ClientKey) == sess.Client {
			s.commitLocked(provider, u.SessionID, root, u.AuthID, model, tr.Thread, known && tr.Side, manual, at, now)
			if known && x != nil {
				s.noteOriginLocked(x, provider, u.SessionID, root, u.AuthID)
			}
		}
	}
	if u.SessionID != root || at.Before(sess.LastMainAt) || (known && tr.Side) {
		return // a subagent, a fork, a side request, or a late record from an older request
	}
	sess.LastMainAt = at
	sess.Provider, sess.Model, sess.RoutedModel = provider, u.Model, model
	// The served account is the one that answered: a late answer from the old account after a
	// switch names that account, so the cache the band shows is the one that was written. It is not
	// a move: only a change of the binding writes the switch record (commitLocked, applyLocked).
	sess.ServedAuth = u.AuthID
	// Input without the cached part, which Codex counts in it: the same for every provider.
	input := freshInput(provider, u.Input, u.CacheRead, u.CacheCreation)
	sess.Last = Tokens{Input: input, Output: output, CacheRead: u.CacheRead, CacheCreation: u.CacheCreation, At: now}
	if tr.Identity.Purpose == PurposeCompact {
		// It read the conversation it replaced: how long the new one is, the next reply says.
		sess.Last = Tokens{}
	}
	sess.Totals.Input += input
	sess.Totals.Output += output
	sess.Totals.CacheRead += u.CacheRead
	sess.Totals.CacheCreation += u.CacheCreation
	s.dirty = true
}

// takenKept is how many usage records' ids are held to know one handed over again.
// ponytail: a plain ring; a record handed over again after this many others is counted again.
const takenKept = 4096

// takenLocked tells whether the record of this execution was taken before, and holds its id if
// not. A record without an id is never held: it cannot be told from another.
func (s *State) takenLocked(id string) bool {
	if id == "" {
		return false
	}
	if _, ok := s.taken[id]; ok {
		return true
	}
	if len(s.takenRing) < takenKept {
		s.takenRing = append(s.takenRing, id)
	} else {
		delete(s.taken, s.takenRing[s.takenNext])
		s.takenRing[s.takenNext] = id
		s.takenNext = (s.takenNext + 1) % takenKept
	}
	s.taken[id] = struct{}{}
	return false
}

// toolLineLocked writes a tool's own tokens as a line that is no attempt, under the request of the
// attempt they ran within. That attempt's record carried the reading and decided everything else.
func (s *State) toolLineLocked(u Usage, provider, root string, tr trace, at time.Time) {
	output, reasoning := allOutput(provider, u.Executor, u.Output, u.Reasoning)
	s.log = append(s.log, LogEntry{T: at.UnixMilli(), Account: u.AuthID, Provider: provider, Session: RawSession(root),
		Agent: u.SessionID != "" && u.SessionID != root, Model: u.Model, ToolOf: tr.Served.Model,
		Input: freshInput(provider, u.Input, u.CacheRead, u.CacheCreation), Output: output, Reasoning: reasoning,
		CacheRead: u.CacheRead, CacheWrite: u.CacheCreation, TierAsked: tr.Tier, Remote: tr.Remote,
		Requested: tr.Requested, Client: tr.Client, Route: tr.Route, Method: AccountingMethod, Epoch: s.epochLocked(u.AuthID, at)})
}

// epochLocked is the weekly window an attempt that began at at ran in, by its reset in unix
// milliseconds, where the account's last reading reports one that holds that time; else 0.
func (s *State) epochLocked(authID string, at time.Time) int64 {
	c := s.creds[authID]
	if c == nil {
		return 0
	}
	week, ok := c.Windows[KindWeekly]
	if !ok || !week.hasReportedReset() || !week.ResetAt.After(at) || at.Before(week.ResetAt.Add(-7*24*time.Hour)) {
		return 0
	}
	return week.ResetAt.UnixMilli()
}

// failedLocked classifies a failed attempt, notes when its account last failed, and keeps the
// failure as why the session may leave the account it is bound to.
func (s *State) failedLocked(u Usage, provider, root, model string, compact bool, at, now time.Time) string {
	c := s.memberLocked(u.AuthID, provider)
	usedUp := c != nil && s.classifyLocked(c, u.Model, now).Blocked
	kind := ClassifyFailure(Attempt{Status: u.StatusCode, Body: u.ErrorText, TTFT: u.TTFT, Wait: u.Latency, Compact: compact, UsedUp: usedUp})
	end := at.Add(u.Latency)
	if end.After(s.failedAt[u.AuthID]) {
		s.failedAt[u.AuthID] = end
	}
	if u.StatusCode != 0 && healthFailure(kind) && !end.Before(s.refusals[u.AuthID].at) {
		s.refusals[u.AuthID] = refusal{kind: kind, status: u.StatusCode, wait: u.Latency, model: model, at: end}
	}
	if c != nil && restCounts(kind, u.StatusCode, u.Latency) {
		c.health.failed(kind, u.StatusCode, u.Latency, end, *s.cfg.Recovery)
	}
	if u.SessionID == "" || c == nil {
		return kind // no session, or a record of an account the proxy no longer holds: history
	}
	key, b := s.boundLocked([]string{provider}, u.SessionID, root)
	if b == nil || b.AuthID != u.AuthID {
		return kind
	}
	m := modelKey(model)
	if !healthFailure(kind) {
		s.episodeFailureLocked(episodeKey{key, m}, root, b, u, kind, at, now)
		return kind
	}
	if s.failures[key] == nil {
		s.failures[key] = map[string]*Cause{}
	}
	// The first failure since the last success says why; a run of the same kind is counted.
	if prev := s.failures[key][m]; prev != nil {
		if prev.Kind == kind {
			prev.Count++
		}
		s.episodeFailureLocked(episodeKey{key, m}, root, b, u, kind, at, now)
		return kind
	}
	s.failures[key][m] = &Cause{Kind: kind, Status: u.StatusCode, WaitMs: u.Latency.Milliseconds(), Count: 1}
	s.episodeFailureLocked(episodeKey{key, m}, root, b, u, kind, at, now)
	return kind
}

// switchedElsewhereLocked tells whether the user switched a binding to another account than the one
// named. A connection can hold a compact to the account they left (connection.go): that moves nothing,
// and the thread's next main turn decides.
func (s *State) switchedElsewhereLocked(key, account string) bool {
	b := s.bindings[key]
	return b != nil && b.Reason == switchedReason && b.AuthID != account
}

// commitLocked moves a thread's binding only after a request succeeded. A request that carried
// a message thread proves the thread now lives on authID, and so does a turn's success once the
// bound account stopped being offered. A side request (a permission check, a title) only binds a
// thread that has no account yet: it may run on a smaller model whose limits say nothing about
// where the conversation fits. A subagent without a thread of its own keeps following its parent.
func (s *State) commitLocked(provider, canonical, root, authID, model string, threaded, side, manual bool, at, now time.Time) {
	key := provider + "|" + canonical
	b := s.bindings[key]
	if b != nil && b.AuthID != authID && at.Before(b.At) {
		return // sent before the binding was set: it says nothing of where the thread lives now
	}
	if threaded {
		// Whatever becomes of the binding, the thread's latest message is on authID now.
		defer func() {
			if b := s.bindings[key]; b != nil {
				b.ThreadAuth = authID
			}
		}()
	}
	m := modelKey(model)
	why, displaced := s.displaced[key][m]
	if manual {
		why, displaced = leaving{MoveUser, manualMove}, true
	}
	moved := threaded || (displaced && !side)
	switch {
	case b != nil && b.AuthID == authID:
		// A later request served here: one sent before it, answered late elsewhere, is older news.
		if !side {
			b.LastUsed = now
		}
		if at.After(b.At) {
			b.At = at
		}
		delete(s.displaced[key], m)
		delete(s.failures[key], m)
		return
	case b != nil && !moved, b != nil && b.Reason == switchedReason && !displaced:
		// A late success elsewhere, a thread on the old account answering after the user switched,
		// leaves the account the user chose: it moves only once that one stops being offered.
		return
	case b == nil && canonical != root && !threaded:
		return
	case b == nil && canonical != root && s.bindings[provider+"|"+root] != nil && s.bindings[provider+"|"+root].extra &&
		s.bindings[provider+"|"+root].AuthID == authID:
		// While its parent's binding is extra-derived, a child served there keeps following it.
		return
	}
	delete(s.displaced[key], m)
	reason := s.classifyLocked(s.creds[authID], model, now).Reason
	if b == nil {
		s.bindings[key] = &Binding{AuthID: authID, Reason: reason, LastUsed: now, At: at}
		s.dirty = true
		return
	}
	reason = "previous account unavailable; " + reason
	if manual {
		reason = manualMove
	}
	// An episode the move ends gives the move its retries.
	if e := s.episodes[episodeKey{key, m}]; e != nil {
		s.endEpisodeLocked(episodeKey{key, m}, root, e, nil, now)
	}
	kind, cause := s.moveCauseLocked(key, m, b.AuthID, why, displaced, model, now)
	if c := s.creds[b.AuthID]; c != nil && (kind == MoveRest || kind == MoveFailed && c.health.resting(now)) {
		// It failed and now rests: the move says both.
		kind, cause = MoveRest, c.health.cause()
	}
	s.bindings[key] = &Binding{AuthID: authID, Reason: reason, LastUsed: now, At: at, Kind: kind, Cause: cause,
		ThreadAuth: b.threadAuth()}
	delete(s.failures, key)
	for ek := range s.episodes {
		if ek.binding == key {
			delete(s.episodes, ek)
		}
	}
	for ek := range s.hung {
		if ek.binding == key {
			delete(s.hung, ek)
		}
	}
	s.movedLocked(provider, canonical, root, b.AuthID, authID, model, kind, cause, now)
}

// moveCauseLocked says why a binding left its account, from what quota-pilot saw: what the pick
// that left it out knew (a refusal, an idle move, an account gone), else the account's failure in
// this binding, else its recent refusal in any session, else nothing, which says so.
func (s *State) moveCauseLocked(key, m, from string, why leaving, displaced bool, model string, now time.Time) (string, *Cause) {
	if displaced && why.kind != "" && why.kind != MoveLeftOut && why.kind != MoveRest && why.kind != MoveHung {
		return why.kind, &Cause{Reason: why.reason}
	}
	if displaced && why.kind == MoveRest {
		return MoveRest, nil // its rest's cause, filled in by the caller while it rests
	}
	f := s.failures[key][m]
	switch {
	case f == nil:
		return MoveLeftOut, s.refusalLocked(from, now)
	case f.Kind == FailSignIn:
		return MoveSignIn, f
	case f.Kind == FailModel:
		f.Model = model
		return MoveModel, f
	case f.Kind == FailQuota:
		return MoveQuota, &Cause{Reason: s.classifyLocked(s.creds[from], model, now).Reason}
	}
	return MoveFailed, f
}

// refusal is an account's last refusal (State.refusals).
type refusal struct {
	kind   string
	status int
	wait   time.Duration
	model  string    // the model the pick named
	at     time.Time // when it ended
}

// refusalLookback is how long before a left-out move an account's refusal still says why: the
// proxy's cooldown after a refused sign-in, longer than most of its others.
const refusalLookback = 30 * time.Minute

// refusalLocked is a left-out move's cause: the account's last refusal, when recent.
func (s *State) refusalLocked(id string, now time.Time) *Cause {
	r, ok := s.refusals[id]
	if !ok || now.Sub(r.at) > refusalLookback {
		return nil
	}
	c := &Cause{Kind: r.kind, Status: r.status, WaitMs: r.wait.Milliseconds()}
	if r.kind == FailModel {
		c.Model = r.model
	}
	return c
}

// movedLocked records a binding that changed account: an event line for the thread, and for the
// main conversation's own binding its switch record. A child's own thread (a Codex child) moving
// never writes the main conversation's record.
func (s *State) movedLocked(provider, canonical, root, from, to, model, kind string, cause *Cause, now time.Time) {
	s.log = append(s.log, LogEntry{T: now.UnixMilli(), Session: RawSession(root), Agent: canonical != root, Account: to,
		Provider: provider, Model: model, Poll: true, Ev: EventMove, From: from, Move: kind, Cause: cause})
	s.dirty = true
	if canonical != root {
		return
	}
	sess := s.sessionLocked(root, now)
	sess.closeChoice(OwnedStale)
	sess.LastSwitch = &Switch{From: from, To: to, At: now, Kind: kind, Cause: cause}
	s.advanceBindingLocked(root, sess, now)
}

func (s *State) advanceBindingLocked(root string, sess *session, now time.Time) {
	q := sess.offer
	carried := q != nil && q.Status == "accepted" && q.generation == sess.Generation && s.routes[root].episode == q.Episode
	sess.Generation++
	sess.GenerationAt = now
	if carried {
		q.generation = sess.Generation
	}
}

// threadAuth is the account the binding's message thread lives on: the one it last answered on.
func (b *Binding) threadAuth() string {
	if b == nil {
		return ""
	}
	if b.ThreadAuth != "" {
		return b.ThreadAuth
	}
	if b.Kind != "" {
		return ""
	}
	return b.AuthID
}

// threadStaysLocked prevents a pinned continuation from undoing a binding change or bypassing
// routing rules such as idle relocation. From CLIProxyAPI 8.0.68 the host offers only the thread's
// owner, so a session that should run elsewhere needs a stateless replay.
func (s *State) threadStaysLocked(canonical, root, model string, now time.Time) bool {
	key, b := s.boundLocked([]string{"claude"}, canonical, root)
	if b == nil {
		// Its owner may be an account that is not in use, and the proxy would offer no other.
		return !s.limitedLocked("claude", now)
	}
	if b.threadAuth() != b.AuthID {
		return false
	}
	if failed := s.failedAt[b.AuthID]; !failed.IsZero() && !failed.Before(s.listed[b.AuthID][modelKey(model)]) {
		return false
	}
	if s.unfitLocked(key, b, model, now) {
		return false
	}
	c := s.creds[b.AuthID]
	if other := s.takeoverLocked(c, model, now); other != "" {
		return !s.moveIdleLocked(b, c, s.classifyLocked(s.creds[other], model, now), model, now)
	}
	return true
}

// unfitLocked tells whether a binding's account should not take its next turn of model: it failed the
// session since it last answered it, or is gone, disabled, resting, used up or not in use.
func (s *State) unfitLocked(key string, b *Binding, model string, now time.Time) bool {
	ek := episodeKey{key, modelKey(model)}
	if s.failures[key][ek.model] != nil || s.episodes[ek] != nil || s.hung[ek] {
		return true
	}
	c := s.creds[b.AuthID]
	return c == nil || c.Disabled || c.health.resting(now) || s.classifyLocked(c, model, now).Blocked ||
		!s.usableLocked(c.Provider, model, now, nil).has(c.ID)
}

// offerableLocked tells whether nothing known keeps the proxy from offering an account for model: no
// cooldown it reported, and no registration that leaves the model out.
func (s *State) offerableLocked(c *Cred, model string, now time.Time) bool {
	return !(c.Unavailable && now.Before(c.NextRetryAfter)) && !s.excludesLocked(c.ID, model)
}

func (s *State) excludesLocked(id, model string) bool {
	key := modelKey(model)
	reg := s.registry[id]
	return key != "" && !familySelector(key) && reg.matches(s.inventory[id]) && len(reg.Models) > 0 && !registers(reg.Models, key)
}

// canTakeLocked tells whether an account can take a session's model now, by evidence only: held,
// enabled, in the pool, not used up for it, and listed by a pick for that model since it last failed.
func (s *State) canTakeLocked(id, model string, now time.Time) bool {
	return s.canTakeAt(s.creds[id], model, now, false)
}

// canTakeAt is canTakeLocked for c as read, counted as listed when listedNow, as a pick lists
// those it is offered before it decides.
func (s *State) canTakeAt(c *Cred, model string, now time.Time, listedNow bool) bool {
	if c == nil || c.Disabled || c.health.resting(now) || s.classifyLocked(c, model, now).Blocked {
		return false
	}
	if !listedNow && !s.offerableLocked(c, model, now) || !s.usableLocked(c.Provider, model, now, nil).has(c.ID) {
		return false
	}
	at := s.listed[c.ID][modelKey(model)]
	if listedNow {
		at = now
	}
	return !at.IsZero() && at.After(s.failedAt[c.ID])
}

// modelKey is a model as a pick and its usage record both name it: without a context or thinking
// suffix ("[1m]", "(high)"), which one may carry and the other not.
func modelKey(model string) string {
	return policy.ModelKey(model)
}

func (s *State) sessionLocked(root string, now time.Time) *session {
	sess := s.sessions[root]
	if sess == nil {
		sess = &session{}
		s.sessions[root] = sess
	}
	sess.LastSeen = now
	return sess
}

// Candidate is one credential offered by the host for a pick.
type Candidate struct {
	ID       string
	Provider string
}

// PickInput is the part of a scheduler pick the core needs.
type PickInput struct {
	Provider   string
	Providers  []string
	Model      string
	Canonical  string
	Parent     string
	Candidates []Candidate
	// RequestID is the host's id of the execution the pick serves, and Scope its caller scope, as
	// the pick's metadata carries them; "" where it carries none (before CLIProxyAPI 8.1).
	RequestID string
	Scope     string
}

// PickResult is the core's decision. Handled false leaves the pick to the host; Reject declines
// it, Reason saying why to the client. Status and Code are set on a refusal because of the choice of
// accounts: the HTTP status that answers it and the stop reason's code.
type PickResult struct {
	Handled bool
	AuthID  string
	Reason  string
	Reject  bool
	Status  int
	Code    string
}

// Pick chooses a credential for one attempt. Every pick with a session id is handled, and every pick
// at all while an account of its provider is not in use. It never
// changes a binding: the host may still fail this attempt, and only a success moves a thread. While
// the bound account's retry episode waits for it, a pick of another account is declined
// (PickResult.Reject). A pick that does not offer the bound account while an attempt it was just
// answered with has no record yet waits up to recordWait for that record, with the state unlocked.
func (s *State) Pick(in PickInput) PickResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	deadline := time.Time{}
	for {
		r, wait := s.pickLocked(in, deadline.IsZero() || time.Now().Before(deadline))
		if wait == nil {
			return r
		}
		if deadline.IsZero() {
			deadline = time.Now().Add(recordWait)
		}
		s.mu.Unlock()
		select {
		case <-wait:
		case <-time.After(time.Until(deadline)):
		}
		s.mu.Lock()
	}
}

// pickLocked takes a pick as decideLocked decides it, or returns a channel to wait on for a usage
// record first.
func (s *State) pickLocked(in PickInput, mayWait bool) (PickResult, chan struct{}) {
	now := s.now()
	s.lastActivity = now
	d := s.decideLocked(in, now, mayWait)
	switch {
	case in.RequestID != "":
		s.pickIDs = pickIDsCarried
	case s.pickIDs == pickIDsUnknown:
		s.pickIDs = pickIDsMissing
	}
	// An unjoined first pick cannot grant the choice to a later retry.
	if d.extra.exec == nil && in.Canonical != "" && in.Parent == "" {
		if sess := s.sessions[in.Canonical]; sess != nil {
			if c := sess.lastChoice(); c != nil && c.execution != nil {
				sess.closeChoice(ExtraUnjoined)
			}
		}
	}
	if d.Outcome == OutcomeHost {
		return PickResult{}, nil
	}
	settled := map[string]bool{d.Bound: true}
	for _, c := range in.Candidates {
		if !Supported(strings.ToLower(c.Provider)) {
			continue // beside a provider that is limited
		}
		s.credLocked(c.ID, c.Provider)
		settled[c.ID] = true
		if s.listed[c.ID] == nil {
			s.listed[c.ID] = map[string]time.Time{}
		}
		s.listed[c.ID][modelKey(in.Model)] = now
	}
	// What the decision read of a fall due by now (Cred.at) is taken into the windows.
	for id := range settled {
		if c := s.creds[id]; c != nil {
			for kind := range c.tracks {
				c.settle(kind, now)
			}
		}
	}
	refused := PickResult{Handled: true, Reject: true, Reason: d.Reason, Status: d.status, Code: d.ReasonCode}
	switch {
	case d.Outcome == OutcomeStop && in.Canonical == "":
		return refused, nil
	case d.unbound:
		return PickResult{Handled: true, AuthID: d.AuthID, Reason: d.Reason}, nil
	}
	root := RootSession(in.Canonical, in.Parent)
	s.sessionLocked(root, now).noteBandScope(in.Scope)
	if d.choiceReason != "" {
		s.sessions[root].closeChoice(d.choiceReason)
	}
	if x := d.extra.exec; x != nil {
		x.manual = d.ExtraUsagePermission == ExtraUsageManual
		x.placed, x.suppressed = "", x.suppressed || d.suppressed
		if d.ExtraUsagePermission == ExtraUsageAutomatic || d.ExtraUsagePermission == ExtraUsageManual {
			x.placed = d.AuthID
		}
	}
	s.noteExtraPickLocked(in, root, d, d.extra, now)
	key, b := s.boundLocked(pickProviders(in), in.Canonical, root)
	ek := episodeKey{key, modelKey(in.Model)}
	if d.away || d.sheds {
		delete(s.episodes, ek)
	}
	s.episodeLocked(ek, root, b, now)
	switch d.Outcome {
	case OutcomeStop:
		return refused, nil
	case OutcomeKeep:
		// On older hosts a root pick without execution metadata is the
		// only activity signal. Never count a known title or child as main.
		if x := s.joinLocked(in, root); in.Canonical == root && (x == nil || x.identity.Purpose == PurposeMain) {
			b.LastUsed = now
		}
		delete(s.displaced[key], modelKey(in.Model))
		if e := d.episode; e != nil && e.tryAt.IsZero() && e.tries < retries {
			e.tries++
			e.tryAt = now
		}
		s.inflight[ek] = now
		return PickResult{Handled: true, AuthID: d.AuthID, Reason: d.Reason}, nil
	case OutcomeDecline:
		e := d.episode
		provider, _, _ := strings.Cut(key, "|")
		s.log = append(s.log, LogEntry{T: now.UnixMilli(), Session: RawSession(root), Agent: in.Canonical != root, Account: e.account,
			Provider: provider, Model: in.Model, Poll: true, Ev: EventDecline, Note: e.cause.Kind,
			Since: max(0, now.Sub(e.firstEnd).Milliseconds())})
		return PickResult{Handled: true, Reject: true, Reason: d.Reason}, nil
	case OutcomeWait:
		return PickResult{}, s.recorded
	}
	// A manual pick has its own execution. A session-wide displacement
	// would let a late success from an unrelated request take this move.
	if b != nil && d.ExtraUsagePermission != ExtraUsageManual {
		if s.displaced[key] == nil {
			s.displaced[key] = map[string]leaving{}
		}
		s.displaced[key][modelKey(in.Model)] = d.why
		// The takeover boundary: a failure of an attempt on the bound account sent before now says
		// nothing of a retry, as its request has moved on.
		s.elsewhere[ek] = now
		delete(s.inflight, ek)
	}
	return PickResult{Handled: true, AuthID: d.AuthID, Reason: d.Reason}, nil
}

// NeedsQuotaRead tells whether a pick would choose blind, so the quota is worth reading first: the
// ranking decides it (the thread is unbound, or idle past its cache and not where the user put it),
// and the top offer's quota is unknown. A measured non-weekly limit can share that tier. While an
// account is not in use it also tells of a pick that would stop on what was read a while ago.
func (s *State) NeedsQuotaRead(in PickInput) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.needsQuotaReadLocked(in, s.now())
}

func (s *State) needsQuotaReadLocked(in PickInput, now time.Time) bool {
	offer := s.splitOfferLocked(in, now)
	if offer.limited {
		if d := s.decideLocked(in, now, false); d.Outcome == OutcomeStop {
			return len(d.stale) > 0
		}
	} else if in.Canonical == "" || len(offer.unmanaged) > 0 {
		return false
	}
	if len(offer.pool) == 0 {
		return false
	}
	key, b := s.boundLocked(pickProviders(in), in.Canonical, RootSession(in.Canonical, in.Parent))
	if b != nil && (b.Reason == switchedReason || !s.idleEnoughLocked(b, now)) {
		provider, _, _ := strings.Cut(key, "|")
		if !offer.limited || !offer.poolOf(provider).leaves(b.AuthID, in.Model) {
			return false
		}
	}
	ranked := s.rankLocked(offer.pool, in.Model, now, true)
	if offer.limited {
		s.ableFirstLocked(ranked, in.Model, now)
	}
	return ranked[0].Tier == 2 && ranked[0].Reason == "quota unknown"
}

// StaleStop names the accounts whose old readings would stop a pick of in, the ones worth reading
// first; none when it would not stop on a reading.
func (s *State) StaleStop(in PickInput) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.decideLocked(in, s.now(), false).stale
}

// stopEvidenceAge is how old what stops a request may be: a reset that came early ends the stop with
// the next request, and that request causes at most one read a minute.
const stopEvidenceAge = time.Minute

// leftOutLocked is why a pick did not take a bound account: removed from the proxy, not in use (away),
// disabled, or not offered for a reason the proxy did not tell.
func (s *State) leftOutLocked(id string, away bool) leaving {
	switch c := s.creds[id]; {
	case c == nil:
		return leaving{MoveGone, "removed"}
	case away:
		return leaving{MoveChoice, notInUse}
	case c.Disabled:
		return leaving{MoveGone, "disabled"}
	}
	return leaving{kind: MoveLeftOut}
}

// refusedLocked tells whether a bound session leaves an account that is read as used up and has
// since turned a request away. The host offers such an account again until a cooldown of its own
// starts, and every try costs the request a round trip, so a ready account takes the session at
// once. It holds for a session the user switched too: the account cannot serve it.
func (s *State) refusedLocked(b *Binding, c *Cred, best Ranked, model string, now time.Time) bool {
	if c == nil || c.refusedAt.IsZero() || best.Blocked || best.ID == b.AuthID {
		return false
	}
	return s.classifyLocked(c, model, now).Blocked
}

// moveIdleLocked tells whether a bound session moves now: idle for longer than a prompt cache
// lives, so the move costs nothing, on an account it would no longer be given while a ready one
// is offered. A session the user switched stays where they put it.
func (s *State) moveIdleLocked(b *Binding, c *Cred, best Ranked, model string, now time.Time) bool {
	if b.Reason == switchedReason || !s.idleEnoughLocked(b, now) || best.Tier != 1 || best.ID == b.AuthID {
		return false
	}
	return s.classifyLocked(c, model, now).Tier == 3
}

// idleEnoughLocked tells whether a binding has rested unused long enough to move while idle; never
// when the policy turns the move off.
func (s *State) idleEnoughLocked(b *Binding, now time.Time) bool {
	idle := s.cfg.moveAfterIdle()
	return idle > 0 && now.Sub(b.LastUsed) >= idle
}

// boundLocked returns the thread's own binding, else the one of its main session, with its key.
func (s *State) boundLocked(providers []string, canonical, root string) (string, *Binding) {
	for _, id := range []string{canonical, root} {
		for _, p := range providers {
			if b := s.bindings[p+"|"+id]; b != nil {
				return p + "|" + id, b
			}
		}
	}
	return "", nil
}

func pickProviders(in PickInput) []string {
	if in.Provider != "" {
		return []string{strings.ToLower(in.Provider)}
	}
	out := make([]string, 0, len(in.Providers))
	for _, p := range in.Providers {
		out = append(out, strings.ToLower(p))
	}
	sort.Strings(out)
	return out
}

// FallbackPick is used when deciding panicked: the first candidate by id.
func FallbackPick(cands []Candidate) string {
	if len(cands) == 0 {
		return ""
	}
	ids := make([]string, 0, len(cands))
	for _, c := range cands {
		ids = append(ids, c.ID)
	}
	sort.Strings(ids)
	return ids[0]
}

// Ranked is one credential in routing order.
type Ranked struct {
	ID   string
	Tier int // 1 ready, 2 no weekly ranking, 3 limited
	// Reason is the rank in English for the log; Code says it (decision.go), and
	// Window names the window kind it rests on, "" for none.
	Reason  string
	Code    string
	Window  string
	Blocked bool      // known to be unable to serve right now
	Resting bool      // it rests: it serves only when nothing else can
	BackAt  time.Time // when the window that limits it resets; zero when none or unknown
	reset   time.Time
	// spent, on an account whose quota is unknown, says a stale reading still proves it cannot serve
	// a new session: within a window use only grows, so one read used up or low before its reset
	// still is.
	spent bool
	// provider and cred are the account as ranked; order is how the account order placed it, nil
	// when no order of its provider ranked it (order.go).
	provider string
	cred     *Cred
	order    *orderNote
}

// rankLocked orders candidates for one model. When the host offers an account for that
// model, a cooldown reported on another model must not disqualify it.
func (s *State) rankLocked(cands []Candidate, model string, now time.Time, offered bool) []Ranked {
	out := make([]Ranked, 0, len(cands))
	for _, cand := range cands {
		c := s.candidateLocked(cand)
		r := s.classify(c, model, now, offered)
		r.provider, r.cred = c.Provider, c
		out = append(out, r)
	}
	// An account that can serve and is not resting first, whatever its tier; then the resting ones;
	// then those that cannot serve.
	group := func(r Ranked) int {
		switch {
		case r.Resting:
			return 1
		case r.Blocked:
			return 2
		}
		return 0
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if group(a) != group(b) {
			return group(a) < group(b)
		}
		if a.Tier != b.Tier {
			return a.Tier < b.Tier
		}
		if a.Blocked != b.Blocked {
			return b.Blocked
		}
		if a.Tier == 2 && a.spent != b.spent {
			return b.spent
		}
		if a.Tier == 1 && !a.reset.Equal(b.reset) {
			// A window that names no reset is not about to expire: a known reset comes first.
			if a.reset.IsZero() != b.reset.IsZero() {
				return b.reset.IsZero()
			}
			return a.reset.Before(b.reset)
		}
		return a.ID < b.ID
	})
	s.orderReadyLocked(out, model, now)
	return out
}

// candidateLocked is an offered account as a pick reads it: the one held or, before a pick first
// holds it (credLocked), a new one with no readings. It changes nothing.
func (s *State) candidateLocked(cand Candidate) *Cred {
	provider := strings.ToLower(cand.Provider)
	c := s.creds[cand.ID]
	switch {
	case c == nil || provider != "" && c.Provider != "" && c.Provider != provider:
		return &Cred{ID: cand.ID, Provider: provider, Windows: map[string]Window{}}
	case provider != "" && c.Provider == "":
		named := *c
		named.Provider = provider
		return &named
	}
	return c
}

// effective returns a window's remaining fraction and next reset as of now, and whether it is
// fresh enough to rank on. It only reads: a fall due to be decided reads as decided (Cred.at). A
// limit lost since is not fresh. Only the original windows have refill rules. Other durations and
// scopes need a new reading before we can show a refill.
func (s *State) effective(c *Cred, kind string, now time.Time) (rem float64, reset time.Time, present, fresh bool) {
	w, ok := c.at(kind, now)
	if !ok {
		return 0, time.Time{}, false, false
	}
	if !w.ResetAt.IsZero() && !now.Before(w.ResetAt) {
		// A weekly window runs on a fixed schedule. A 5-hour window starts at the next use, so
		// its next reset is unknown until a reading comes.
		if !weeklyViewKind(kind) {
			return w.Remaining, w.ResetAt, true, false
		}
		if kind == KindFiveHour {
			return 1, time.Time{}, true, false
		}
		return 1, NextWeeklyReset(w.ResetAt, now), true, false
	}
	fresh = !w.Stale && now.Sub(w.ObservedAt) <= s.cfg.staleAfter() && !c.lost(w.wordKey())
	return w.Remaining, w.ResetAt, true, fresh
}

// NextWeeklyReset is the first reset of a weekly window after now, given one reset of it: a
// weekly window runs on a fixed schedule, so one that ended rolls on by whole weeks.
func NextWeeklyReset(reset, now time.Time) time.Time {
	if now.Before(reset) {
		return reset
	}
	const week = 7 * 24 * time.Hour
	return reset.Add((now.Sub(reset)/week + 1) * week)
}

func (s *State) classifyLocked(c *Cred, model string, now time.Time) Ranked {
	return s.classify(c, model, now, false)
}

func (s *State) classify(c *Cred, model string, now time.Time, offered bool) Ranked {
	r := s.quotaRank(c, model, now, offered)
	// Rest is not a quota limit: a resting account that could serve keeps its tier, not Blocked.
	if c != nil && !r.Blocked && c.health.resting(now) {
		r.Resting, r.Reason, r.Code, r.Window, r.BackAt = true, c.health.reason(), RankResting, "", c.health.until
	}
	return r
}

const nonweeklyMeasured = "non-weekly quota measured"

func (s *State) quotaRank(c *Cred, model string, now time.Time, offered bool) Ranked {
	if c == nil {
		return Ranked{Tier: 2, Reason: "quota unknown", Code: RankUnknown}
	}
	r := Ranked{ID: c.ID}
	if c.Disabled {
		r.Tier, r.Reason, r.Code, r.Blocked = 3, "disabled", RankDisabled, true
		return r
	}
	weekly, weeklyReset, weeklyPresent, weeklyFresh := s.effective(c, KindWeekly, now)
	five, fiveReset, fivePresent, fiveFresh := s.effective(c, KindFiveHour, now)
	// Compare before display rounding. Allow only cancellation noise from
	// converting utilization to remaining (1 - used/100).
	fiveLow := fivePresent && five+1e-16 < s.cfg.MinFiveHourLeftPercent/100 && (fiveReset.IsZero() || fiveReset.Sub(now) > s.cfg.refillSoon())
	// What a reading, fresh or not, proves before its reset: a window whose reset passed reads full.
	r.spent = weeklyPresent && weekly <= 0 || fivePresent && five <= 0 || fiveLow
	// A fresh window at zero blocks on its own, whatever the other windows say.
	// Each used-up window must clear. An unknown reset prevents a prediction.
	block := func(kind, reason string, reset time.Time) {
		if !r.Blocked || !r.BackAt.IsZero() && (reset.IsZero() || reset.After(r.BackAt)) ||
			reset.Equal(r.BackAt) && reason < r.Reason {
			r.Tier, r.Reason, r.Code, r.Window, r.Blocked, r.BackAt = 3, reason, RankUsedUp, kind, true, reset
		}
	}
	if weeklyPresent && weeklyFresh && weekly <= 0 {
		block(KindWeekly, "weekly quota used up", weeklyReset)
	}
	if fivePresent && fiveFresh && five <= 0 {
		block(KindFiveHour, "5-hour quota used up", fiveReset)
	}
	nonweekly := c.Provider == "codex" && fiveFresh && c.absent(KindWeekly)
	if c.Provider == "codex" {
		for kind, w := range c.Windows {
			if weeklyViewKind(kind) || w.Family != "" || w.DurationSeconds <= 0 || w.Slot == "" {
				continue
			}
			left, reset, _, fresh := s.effective(c, kind, now)
			if !fresh {
				continue
			}
			nonweekly = true
			if left == 0 {
				block(kind, kind+" quota used up", reset)
			}
		}
		if r.Blocked {
			return r
		}
	}
	// A model with a weekly window of its own (Fable) draws on it: it blocks when used up, and its
	// reset, not the account's, says which quota would expire unused first.
	ready, readyKind, readyReset := "weekly quota resets soonest", KindWeekly, weeklyReset
	if bucket := ModelBucket(model); bucket != "" && c.Provider == "claude" {
		rem, reset, present, fresh := s.effective(c, bucket, now)
		switch {
		case present && fresh && rem <= 0:
			block(bucket, windowLabel(bucket)+" quota used up", reset)
			return r
		case !r.Blocked && (present && !fresh || c.lost(bucket)):
			r.Tier, r.Reason, r.Code, r.Window, r.spent = 2, "quota unknown", RankUnknown, bucket, r.spent || present && rem <= 0
			return r
		case present:
			ready, readyKind, readyReset = windowLabel(bucket)+" quota resets soonest", bucket, reset
		}
	}
	if r.Blocked {
		return r
	}
	lost := c.lost("primary") || c.lost("secondary")
	// A Claude account's 5-hour window is waited for until it is read, or the provider says the plan
	// has none; a Codex account's counts only when it has one.
	needFive := fivePresent || c.Provider == "claude" && !c.absent(KindFiveHour)
	switch {
	case !offered && c.Unavailable && now.Before(c.NextRetryAfter):
		r.Tier, r.Reason, r.Code = 2, "cooling down on some model", RankCooling
		return r
	case !lost && !weeklyPresent && nonweekly && (!needFive || fiveFresh):
		r.Tier, r.Reason, r.Code = 2, nonweeklyMeasured, RankMeasured
		return r
	case !weeklyPresent || !weeklyFresh:
		r.Tier, r.Reason, r.Code, r.Window = 2, "quota unknown", RankUnknown, KindWeekly
		return r
	case needFive && (!fivePresent || !fiveFresh):
		r.Tier, r.Reason, r.Code, r.Window = 2, "quota unknown", RankUnknown, KindFiveHour
		return r
	case lost:
		r.Tier, r.Reason, r.Code = 2, "quota unknown", RankUnknown
		return r
	case fiveLow:
		r.Tier, r.Reason, r.Code, r.Window, r.BackAt = 3, "5-hour quota low", RankLow, KindFiveHour, fiveReset
		return r
	}
	r.Tier, r.Reason, r.Code, r.Window, r.reset = 1, ready, RankReady, readyKind, readyReset
	return r
}

func (s *State) sweepLocked(now time.Time) {
	for k, b := range s.bindings {
		if now.Sub(b.LastUsed) > b.ttl() {
			delete(s.bindings, k)
			s.forgetBindingLocked(k)
			s.dirty = true
		}
	}
	chosen := s.chosenLocked()
	for root, sess := range s.sessions {
		sess.expireChoice(now)
		if now.Sub(sess.LastSeen) > sessionTTL && !chosen[root] {
			delete(s.sessions, root)
			s.dirty = true
		}
	}
	for root, r := range s.routes {
		if now.Sub(r.At) > r.ttl() {
			s.endOfferLocked(root, r, "expired")
			delete(s.routes, root)
			s.routeLineLocked(EventRouteEnd, root, r, "expired", "", now)
			s.dirty = true
		}
	}
	for id, tr := range s.traces {
		if now.Sub(tr.At) > traceTTL {
			delete(s.traces, id)
		}
	}
	for id, c := range s.connections {
		if now.Sub(c.at) > sessionTTL {
			delete(s.connections, id)
		}
	}
	for id, key := range s.selections {
		if _, ok := s.traces[key]; !ok {
			delete(s.selections, id)
		}
	}
	for key, p := range s.provisional {
		if now.Sub(p.at) > provisionalTTL {
			delete(s.provisional, key)
		}
	}
	s.sweepExecutionsLocked(now)
}

// forgetBindingLocked drops what was kept of a binding that is gone: a session resumed later starts
// clean on the account it is given then, with no mark, failure or boundary of the binding before.
func (s *State) forgetBindingLocked(key string) {
	delete(s.displaced, key)
	delete(s.failures, key)
	for ek := range s.episodes {
		if ek.binding == key {
			delete(s.episodes, ek)
		}
	}
	for ek := range s.hung {
		if ek.binding == key {
			delete(s.hung, ek)
		}
	}
	for _, times := range []map[episodeKey]time.Time{s.elsewhere, s.inflight} {
		for ek := range times {
			if ek.binding == key {
				delete(times, ek)
			}
		}
	}
}

// chosenLocked names the sessions with an account or a route the user chose: each is kept as long
// as that choice, so the key that started it still owns it.
func (s *State) chosenLocked() map[string]bool {
	chosen := map[string]bool{}
	for k, b := range s.bindings {
		if _, root, ok := strings.Cut(k, "|"); ok && b.Reason == switchedReason {
			chosen[root] = true
		}
	}
	for root, r := range s.routes {
		if !r.Auto {
			chosen[root] = true
		}
	}
	return chosen
}

// Sweep drops expired bindings, sessions, routes and request markers.
func (s *State) Sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweepLocked(s.now())
}
