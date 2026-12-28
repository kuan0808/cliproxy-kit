package main

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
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
	refused              map[string]pollScope
	pool, pick, stopped  *pollBatch
	// tried is when a pick or a stop last asked for an account's usage, whatever came of it. The two
	// keep separate batches, and together read an account at most once a minute.
	tried map[string]pollTry
}

// pollTry names its batch, as two batches can begin within one tick of a coarse clock.
type pollTry struct {
	at time.Time
	by *pollBatch
}

func newQuotaReads() *quotaReads {
	p := &quotaReads{
		pollTurn: make(chan struct{}, 1), workers: make(chan struct{}, pollWorkers),
		active: map[pollScope]*quotaRead{}, current: map[string]pollScope{}, refused: map[string]pollScope{},
		polledAt: map[pollScope]time.Time{}, planReadAt: map[pollScope]time.Time{},
		tried: map[string]pollTry{},
	}
	p.start()
	return p
}

func (p *quotaReads) start() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ctx == nil || p.ctx.Err() != nil {
		p.ctx, p.cancel = context.WithCancel(context.Background())
		p.pool, p.pick, p.stopped = nil, nil, nil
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

func (r *quotaRead) extend(until time.Time) {
	if !r.until.IsZero() && (until.IsZero() || until.After(r.until)) {
		r.until = until
	}
}

// Demand callers share the list of due reads for a minute, including
// failed reads. Only the list is shared. Each caller has its own wait.
type pollBatch struct {
	at       time.Time
	until    time.Time
	ready    chan struct{}
	complete bool
	jobs     []*quotaRead
	paced    bool // for a pick or a stop: quotaReads.tried limits it

	// A Refresh can time out before ready closes. Only this flag is read
	// before then. Keep its own membership even if the next poll regroups.
	checkingLogins atomic.Bool
	members        map[pollScope][]string
}

func pollOnce(ctx context.Context, fresh time.Duration, asked bool) (bool, []pollOutcome) {
	complete, outcomes, _ := quotaPolls.poll(ctx, fresh, asked, nil)
	return complete, outcomes
}

// poll reads what is due. Callers with the same demand share a batch for a minute, unless one of the
// stale accounts has become due since and the batch was not asked for it.
func (p *quotaReads) poll(ctx context.Context, fresh time.Duration, asked bool, demand **pollBatch, stale ...string) (complete bool, outcomes []pollOutcome, started *pollBatch) {
	p.mu.Lock()
	if p.ctx.Err() != nil {
		p.mu.Unlock()
		return false, nil, nil
	}
	p.wg.Add(1)
	defer p.wg.Done()
	deadline, _ := ctx.Deadline()
	var batch *pollBatch
	if demand != nil {
		batch = *demand
	}
	if batch == nil || time.Since(batch.at) >= minRepoll || p.missed(stale, time.Now()) {
		batch = &pollBatch{at: time.Now(), until: deadline, ready: make(chan struct{}),
			paced: demand != nil && (demand == &p.pick || demand == &p.stopped)}
		started = batch
		for _, id := range stale {
			if due(p.tried[id].at, batch.at, minRepoll) {
				p.tried[id] = pollTry{batch.at, batch}
			}
		}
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
	} else if !batch.until.IsZero() && (deadline.IsZero() || deadline.After(batch.until)) {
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
		r.extend(deadline)
	}
	p.mu.Unlock()
	var labels map[string]string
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
		result := pollOutcome{ID: r.id, Failure: "late", expiredScope: &r.scope}
		if outcome != nil {
			result = *outcome
		}
		if asked && result.Failure != "" {
			if labels == nil {
				labels = state.MaskedLabels()
			}
			result.Label = labels[result.ID]
			if result.Failure != "refused" {
				for _, id := range batch.members[r.scope] {
					if id != result.ID && labels[id] != "" {
						result.AdditionalLabels = append(result.AdditionalLabels, labels[id])
					}
				}
			}
		}
		outcomes = append(outcomes, result)
	}
	if p.ctx.Err() == nil {
		clearCooldowns()
	}
	return true, outcomes, started
}

func (p *quotaReads) updateInventory(infos []core.CredInfo) {
	p.mu.Lock()
	defer p.mu.Unlock()
	state.UpdateInventory(infos)
	listed := make(map[string]core.CredInfo, len(infos))
	for _, info := range infos {
		listed[info.ID] = info
	}
	for id, key := range p.current {
		if info := listed[id]; info.Provider != key.provider || info.Disabled {
			delete(p.current, id)
		}
	}
	for id, key := range p.refused {
		if listed[id].Provider != key.provider {
			delete(p.refused, id)
		}
	}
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
			p.updateInventory(nil)
		}
		return false, nil
	}
	p.emptiedSince = time.Time{}

	p.updateInventory(infos)
	// The scheduling turn serializes sign-in changes. Do not hold the
	// worker lock across host callbacks.
	type request struct {
		info  core.CredInfo
		login pollLogin
	}
	var projects []projectRequest
	if asked {
		projects = businessRequests(ctx, infos)
	}
	var requests []request
	held := make(map[string]pollScope)
	joining := make(map[pollScope]*quotaRead)
	p.mu.Lock()
	for _, info := range infos {
		if info.Disabled || usageEndpoint(info.Provider) == "" {
			continue
		}
		id := info.ID
		key, known := p.current[id]
		held[id] = key
		usage, plan := p.due(id, key, now, fresh, asked, batchInfo)
		if known && !usage && !plan {
			continue
		}
		joining[key] = p.active[key]
		if active := joining[key]; active != nil {
			active.extend(batchInfo.until)
		}
	}
	p.mu.Unlock()
	for _, info := range infos {
		key, enabled := held[info.ID]
		if _, due := joining[key]; !enabled || !due {
			continue
		}
		p.mu.Lock()
		expired := !batchInfo.until.IsZero() && !time.Now().Before(batchInfo.until)
		p.mu.Unlock()
		if expired || ctx.Err() != nil || p.ctx.Err() != nil {
			return false, nil
		}
		if asked && len(requests) == 0 {
			batchInfo.checkingLogins.Store(true)
		}
		requests = append(requests, request{info, readPollLogin(info)})
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if ctx.Err() != nil || p.ctx.Err() != nil || !batchInfo.until.IsZero() && !time.Now().Before(batchInfo.until) {
		return false, nil
	}
	for _, req := range requests {
		id, login := req.info.ID, req.login
		seat, changed := state.SetLoginIdentity(req.info, login.account, login.user, login.valid)
		if login.headers == nil {
			delete(p.current, id)
			state.NoteReadAt(id, "login", 0, now)
			continue
		}
		key := pollScope{provider: req.info.Provider, seat: seat}
		if previous, refused := p.refused[id]; refused {
			if changed || seat != "" && previous.seat != "" && seat != previous.seat {
				delete(p.refused, id)
			} else if seat != "" {
				p.refused[id] = key
			}
		}
		if seat == "" {
			key.signIn = id
			key.account = login.account
		}
		p.current[id] = key
	}
	separate := make(map[pollScope]bool)
	for id, key := range p.refused {
		if _, enabled := held[id]; enabled && key.seat != "" {
			separate[key] = true
		}
	}
	for id, key := range p.current {
		if key.seat == "" {
			continue
		}
		seat := key.shared()
		key.signIn = id
		if joining[key] != nil || p.active[key] != nil {
			separate[seat] = true
		}
	}
	for id, key := range p.current {
		if key.seat == "" {
			continue
		}
		key = key.shared()
		if separate[key] && joining[key] == nil && p.active[key] == nil {
			key.signIn = id
		}
		p.current[id] = key
	}
	if asked {
		batchInfo.members = make(map[pollScope][]string)
	}
	var reads []*quotaRead
	pending := map[pollScope]*quotaRead{}
	for _, req := range requests {
		id, login := req.info.ID, req.login
		key, ok := p.current[id]
		if !ok {
			r := &quotaRead{id: id, usage: true, done: make(chan struct{}), outcome: &pollOutcome{ID: id, Failure: "login"}}
			close(r.done)
			reads = append(reads, r)
			continue
		}
		if asked && key.seat != "" && key.signIn == "" {
			batchInfo.members[key] = append(batchInfo.members[key], id)
		}
		// Recheck after the host lookup. A worker may have finished while
		// we were identifying a second sign-in to the same account.
		usage, plan := p.due(id, key, now, fresh, asked, batchInfo)
		if usage && batchInfo.paced {
			p.tried[id] = pollTry{batchInfo.at, batchInfo}
		}
		r := pending[key]
		if r == nil {
			r = &quotaRead{scope: key, id: id, headers: login.headers, until: batchInfo.until}
			pending[key] = r
			reads = append(reads, r)
		}
		r.usage = r.usage || usage
		r.plan = r.plan || plan
	}
	var batch []*quotaRead
	for _, project := range projects {
		if job := p.scheduleProject(project, batchInfo.until); job != nil {
			batch = append(batch, job)
		}
	}
	for _, r := range reads {
		if r.outcome != nil {
			batch = append(batch, r)
			continue
		}
		key := r.scope
		active := joining[key]
		if active == nil {
			active = p.active[key]
		}
		if active == nil || r.usage && !active.usage {
			if !r.usage && !r.plan {
				continue
			}
			r.done = make(chan struct{})
			if active != nil {
				r.after = active.done
			}
			p.active[key] = r
			p.wg.Go(func() { p.run(r) })
		} else {
			active.plan = active.plan || r.plan
			active.extend(batchInfo.until)
			r = active
		}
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
	for id, last := range p.tried {
		if due(last.at, now, minRepoll) {
			delete(p.tried, id)
		}
	}
	return true, batch
}

// With mu held. missed tells whether an account can be read again that neither a pick nor a stop has
// asked for within a minute.
func (p *quotaReads) missed(ids []string, now time.Time) bool {
	return slices.ContainsFunc(ids, func(id string) bool {
		key, known := p.current[id]
		return known && due(p.polledAt[key], now, minRepoll) && due(p.tried[id].at, now, minRepoll)
	})
}

func (key pollScope) shared() pollScope {
	if key.seat != "" {
		key.signIn = ""
	}
	return key
}

func recordPoll(times map[pollScope]time.Time, key pollScope, at time.Time) {
	times[key] = at
	if seat := key.shared(); at.After(times[seat]) {
		times[seat] = at
	}
}

// With mu held. A passed weekly reset shortens the pool's freshness
// interval, but never bypasses a recent success or rate limit. A paced batch joins a read of the
// account under way, but starts none within a minute of another paced one.
func (p *quotaReads) due(id string, key pollScope, now time.Time, fresh time.Duration, asked bool, batch *pollBatch) (bool, bool) {
	last, profile := p.polledAt[key], p.planReadAt[key]
	usage := due(last, now, fresh) || state.ResetPassed(id) && due(last, now, minRepoll)
	if tried, ok := p.tried[id]; ok && batch.paced && p.active[key] == nil && tried.by != batch && batch.at.Sub(tried.at) < minRepoll {
		usage = false
	}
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
	var body []byte // the usage read here, asked for at at
	var at time.Time
	if r.usage {
		var status int
		var err error
		at = time.Now().UTC()
		body, status, err = httpGet(p.ctx, usageEndpoint(key.provider), r.headers)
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
				if outcome.Failure != "" || body == nil {
					body, at = nil, now
				}
				for id, current := range p.current {
					if current == key {
						// The usage read moments before is the new plan's: taken again after the
						// change, it starts that plan's windows instead of falling to the old ones'.
						if state.SetPlanAt(id, key.provider, core.ClaudePlan(profile), at) && body != nil {
							state.ReadUsage(id, key.provider, body, at)
						}
						recordPoll(p.planReadAt, key, now)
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
		if current != r.scope || failure == "refused" && id != r.id {
			continue
		}
		why := failure
		if why == "" && !state.ReadUsage(id, current.provider, body, at) {
			why = "unreadable"
			outcome.Failure = why
		}
		if why == "" || why == "limited" {
			recordPoll(p.polledAt, current, at)
		}
		if id == r.id {
			switch why {
			case "refused":
				if _, refused := p.refused[id]; !refused {
					p.refused[id] = current.shared()
				}
			case "":
				delete(p.refused, id)
			}
		}
		if why != "" || id == r.id {
			state.NoteReadAt(id, why, outcome.Status, at)
		}
	}
	r.outcome = outcome
}
