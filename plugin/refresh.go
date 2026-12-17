package main

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

var quotaPolls = newQuotaReads()

// The plugin owns provider calls. A pick, a resource and a management
// request can all stop waiting at different times. Shutdown drains them
// before the host releases its callback table.
type quotaReads struct {
	// Only inventory and scheduling take a turn. The mutex protects
	// the bookkeeping shared with workers across turns.
	pollTurn             chan struct{}
	emptiedSince         time.Time
	polledAt, planReadAt map[pollScope]time.Time
	mu                   sync.Mutex
	ctx                  context.Context
	cancel               context.CancelFunc
	wg                   sync.WaitGroup
	workers              chan struct{}
	active               map[pollScope]*quotaRead
	current              map[string]pollScope
	pool, pick           *pollBatch
}

func newQuotaReads() *quotaReads {
	p := &quotaReads{
		pollTurn: make(chan struct{}, 1), workers: make(chan struct{}, pollWorkers),
		active: map[pollScope]*quotaRead{}, current: map[string]pollScope{},
		polledAt: map[pollScope]time.Time{}, planReadAt: map[pollScope]time.Time{},
	}
	p.start()
	return p
}

func (p *quotaReads) start() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ctx == nil || p.ctx.Err() != nil {
		p.ctx, p.cancel = context.WithCancel(context.Background())
		p.pool, p.pick = nil, nil
	}
}

func (p *quotaReads) stop() {
	p.mu.Lock()
	p.cancel()
	p.mu.Unlock()
	p.wg.Wait()
}

type quotaRead struct {
	scope   pollScope
	headers map[string][]string
	id      string
	usage   bool
	until   time.Time // latest caller deadline for work that has not started
	plan    bool
	done    chan struct{}
	after   <-chan struct{} // an earlier profile-only read for this account
	outcome *pollOutcome
}

// Demand callers share the list of due reads for a minute, including
// failed reads. Only the list is shared. Each caller has its own wait.
type pollBatch struct {
	at       time.Time
	until    time.Time
	ready    chan struct{}
	complete bool
	jobs     []*quotaRead
}

func pollOnce(ctx context.Context, fresh time.Duration, asked bool) (bool, []pollOutcome) {
	complete, outcomes, _ := quotaPolls.poll(ctx, fresh, asked, nil)
	return complete, outcomes
}

func (p *quotaReads) poll(ctx context.Context, fresh time.Duration, asked bool, demand **pollBatch) (complete bool, outcomes []pollOutcome, started bool) {
	p.mu.Lock()
	if p.ctx.Err() != nil {
		p.mu.Unlock()
		return false, nil, false
	}
	p.wg.Add(1)
	defer p.wg.Done()
	deadline, _ := ctx.Deadline()
	var batch *pollBatch
	if demand != nil {
		batch = *demand
	}
	if batch == nil || time.Since(batch.at) >= minRepoll {
		started = true
		batch = &pollBatch{at: time.Now(), until: deadline, ready: make(chan struct{})}
		scheduleCtx := ctx
		if demand != nil {
			// The first caller can leave during a host inventory callback.
			*demand = batch
			scheduleCtx = p.ctx
		}
		p.wg.Go(func() {
			defer close(batch.ready)
			select {
			case p.pollTurn <- struct{}{}:
				batch.complete, batch.jobs = p.schedule(scheduleCtx, fresh, asked, batch)
			case <-scheduleCtx.Done():
			case <-p.ctx.Done():
			}
		})
	} else if deadline.After(batch.until) {
		batch.until = deadline
	}
	p.mu.Unlock()
	select {
	case <-batch.ready:
	case <-ctx.Done():
		return false, nil, started
	}
	if !batch.complete {
		return false, nil, started
	}
	p.mu.Lock()
	for _, r := range batch.jobs {
		if !r.until.IsZero() && (deadline.IsZero() || deadline.After(r.until)) {
			r.until = deadline
		}
	}
	p.mu.Unlock()
	for _, r := range batch.jobs {
		select {
		case <-r.done:
		case <-ctx.Done():
		}
		if !r.usage {
			continue
		}
		p.mu.Lock()
		outcome := r.outcome
		p.mu.Unlock()
		if outcome != nil {
			outcomes = append(outcomes, *outcome)
		} else {
			outcomes = append(outcomes, pollOutcome{ID: r.id, Failure: "late", expiredScope: &r.scope})
		}
	}
	if p.ctx.Err() == nil {
		clearCooldowns()
	}
	return true, outcomes, started
}

func (p *quotaReads) schedule(ctx context.Context, fresh time.Duration, asked bool, batchInfo *pollBatch) (bool, []*quotaRead) {
	defer func() { <-p.pollTurn }()
	defer func() {
		if r := recover(); r != nil {
			state.NoteError(fmt.Sprintf("poll panic: %v", r))
		}
	}()
	now := time.Now()
	infos, ok := readInventory()
	if !ok || ctx.Err() != nil || p.ctx.Err() != nil {
		return false, nil
	}
	if len(infos) == 0 {
		// The host lists none before it has loaded its credentials. A list empty for a minute is
		// taken as it is, so accounts kept from before a restart that the proxy no longer holds go.
		if p.emptiedSince.IsZero() {
			p.emptiedSince = now
		} else if now.Sub(p.emptiedSince) >= time.Minute {
			state.UpdateInventory(nil)
		}
		return false, nil
	}
	p.emptiedSince = time.Time{}

	state.UpdateInventory(infos)
	// The scheduling turn serializes sign-in changes. Do not hold the
	// worker lock across host callbacks.
	type request struct {
		info   core.CredInfo
		login  pollLogin
		active *quotaRead
	}
	var requests []request
	held := make(map[string]bool)
	for _, info := range infos {
		if info.Disabled || usageEndpoint(info.Provider) == "" {
			continue
		}
		id := info.ID
		held[id] = true
		p.mu.Lock()
		key, known := p.current[id]
		active := p.active[key]
		usage, plan := p.due(id, key, now, fresh, asked)
		expired := !batchInfo.until.IsZero() && !time.Now().Before(batchInfo.until)
		p.mu.Unlock()
		if expired || ctx.Err() != nil || p.ctx.Err() != nil {
			return false, nil
		}
		if known && !usage && !plan {
			continue
		}
		requests = append(requests, request{info, readPollLogin(info), active})
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if ctx.Err() != nil || p.ctx.Err() != nil || !batchInfo.until.IsZero() && !time.Now().Before(batchInfo.until) {
		return false, nil
	}
	for id := range p.current {
		if !held[id] {
			delete(p.current, id)
		}
	}
	var batch []*quotaRead
	pending := map[pollScope]*quotaRead{}
	for _, req := range requests {
		id, login := req.info.ID, req.login
		seat := state.SetLoginIdentity(req.info, login.account, login.user, login.valid)
		if login.headers == nil {
			delete(p.current, id)
			r := &quotaRead{id: id, usage: true, done: make(chan struct{}), outcome: &pollOutcome{ID: id, Failure: "login"}}
			close(r.done)
			state.NoteReadAt(id, "login", 0, now)
			batch = append(batch, r)
			continue
		}
		key := pollScope{provider: req.info.Provider, seat: seat}
		if seat == "" {
			key.signIn = id
			key.seat = login.account
		}
		p.current[id] = key
		// Recheck after the host lookup. A worker may have finished while
		// we were identifying a second sign-in to the same account.
		usage, plan := p.due(id, key, now, fresh, asked)
		if r := pending[key]; r != nil {
			r.plan = r.plan || plan
			continue
		}
		r := req.active
		if r == nil || r.scope != key {
			r = p.active[key]
		}
		if r == nil || usage && !r.usage {
			if !usage && !plan {
				continue
			}
			previous := r
			r = &quotaRead{scope: key, headers: login.headers, id: id, usage: usage, until: batchInfo.until, plan: plan, done: make(chan struct{})}
			if previous != nil {
				r.after = previous.done
			}
			p.active[key] = r
			p.wg.Go(func() { p.run(r) })
		} else {
			r.plan = r.plan || plan
			if !r.until.IsZero() && (batchInfo.until.IsZero() || batchInfo.until.After(r.until)) {
				r.until = batchInfo.until
			}
		}
		pending[key] = r
		batch = append(batch, r)
	}
	// A replacement file for the same verified seat still owes its
	// one-minute wait. Forget old scopes once that protection expires.
	lifetime := max(fresh, 2*time.Duration(state.Config().IdlePollMinutes)*time.Minute)
	for key, last := range p.polledAt {
		if due(last, now, lifetime) {
			delete(p.polledAt, key)
		}
	}
	for key, last := range p.planReadAt {
		if due(last, now, planTTL) {
			delete(p.planReadAt, key)
		}
	}
	return true, batch
}

// With mu held. A passed weekly reset shortens the pool's freshness
// interval, but never bypasses a recent success or rate limit.
func (p *quotaReads) due(id string, key pollScope, now time.Time, fresh time.Duration, asked bool) (bool, bool) {
	last, profile := p.polledAt[key], p.planReadAt[key]
	usage := due(last, now, fresh) || state.ResetPassed(id) && due(last, now, minRepoll)
	plan := key.provider == "claude" && planDue(profile, state.StartedOver(id), now, asked && due(profile, now, fresh))
	return usage, plan
}

func (r *quotaRead) expired() bool {
	return !r.until.IsZero() && !time.Now().Before(r.until)
}

func (p *quotaReads) run(r *quotaRead) {
	key := r.scope
	outcome := &pollOutcome{ID: r.id}
	defer func() {
		if v := recover(); v != nil {
			state.NoteError(fmt.Sprintf("poll panic: %v", v))
			outcome = &pollOutcome{ID: r.id, Failure: "unreadable"}
		}
		p.mu.Lock()
		if r.usage && r.outcome == nil {
			r.outcome = outcome
		}
		r.headers = nil
		if p.active[key] == r {
			delete(p.active, key)
		}
		p.mu.Unlock()
		// The last waiter may already have left. Finish the reset check
		// after the profile has had a chance to invalidate it.
		defer close(r.done)
		if p.ctx.Err() == nil {
			clearCooldowns()
		}
	}()
	if r.after != nil {
		<-r.after
	}
	select {
	case p.workers <- struct{}{}:
		defer func() { <-p.workers }()
	case <-p.ctx.Done():
		outcome.Failure = "late"
		return
	}
	p.mu.Lock()
	expired := r.expired()
	p.mu.Unlock()
	if expired || p.ctx.Err() != nil {
		outcome.Failure = "late"
		if r.usage {
			p.applyUsage(r, outcome, nil, time.Now())
		}
		return
	}
	if r.usage {
		at := time.Now().UTC()
		body, status, err := httpGet(p.ctx, usageEndpoint(key.provider), r.headers)
		switch {
		case err == context.DeadlineExceeded:
			outcome.Failure = "late"
		case err != nil:
			outcome.Failure = "network"
		case status == http.StatusUnauthorized || status == http.StatusForbidden:
			outcome.Failure, outcome.Status = "refused", status
		case status == http.StatusTooManyRequests:
			outcome.Failure, outcome.Status = "limited", status
		case status != http.StatusOK:
			outcome.Failure, outcome.Status = "http", status
		}
		p.applyUsage(r, outcome, body, at)
	}
	if key.provider == "claude" && r.after == nil {
		p.mu.Lock()
		now := time.Now()
		plan := !r.expired() && p.ctx.Err() == nil && planDue(p.planReadAt[key], state.StartedOver(r.id), now, r.plan)
		p.mu.Unlock()
		if plan {
			profile, code, err := httpGet(p.ctx, "https://api.anthropic.com/api/oauth/profile", r.headers)
			if err == nil && code == http.StatusOK {
				p.mu.Lock()
				defer p.mu.Unlock()
				for id, current := range p.current {
					if current == key {
						state.SetPlan(id, key.provider, core.ClaudePlan(profile))
						p.planReadAt[key] = now
					}
				}
			}
		}
	}
}

// Apply the same observation once per sign-in still in this scope. A
// replacement sign-in must never inherit a late answer for its old seat.
func (p *quotaReads) applyUsage(r *quotaRead, outcome *pollOutcome, body []byte, at time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	failure := outcome.Failure
	for id, current := range p.current {
		if current != r.scope {
			continue
		}
		why := failure
		if why == "" && !state.ReadUsage(id, current.provider, body, at) {
			why = "unreadable"
			outcome.Failure = why
		}
		if why == "" || why == "limited" {
			p.polledAt[current] = at
		}
		state.NoteReadAt(id, why, outcome.Status, at)
	}
	r.outcome = outcome
}
