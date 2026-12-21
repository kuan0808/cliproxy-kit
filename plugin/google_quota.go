package main

import (
	"context"
	"encoding/json"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

type projectRequest struct {
	access *core.ProjectAccess
	login  core.CredInfo
	token  string
}

var cloudProject = regexp.MustCompile(`^[a-z][a-z0-9-]{4,28}[a-z0-9]$`)

// Only an explicit management refresh may inspect an enterprise login.
// Neither a project on its own nor the selected model proves the product.
func businessRequests(ctx context.Context, infos []core.CredInfo) []projectRequest {
	logins := map[string]core.CredInfo{}
	tokens := map[string]string{}
	authenticated := map[string]bool{}
	for _, info := range infos {
		project := info.ProjectID
		if info.Disabled || core.GoogleAdapter(info.Provider) != core.BusinessQuota || !cloudProject.MatchString(project) || tokens[project] != "" || ctx.Err() != nil {
			continue
		}
		raw, err := callHost(pluginabi.MethodHostAuthGet, pluginapi.HostAuthGetRequest{AuthIndex: info.Index})
		var got pluginapi.HostAuthGetResponse
		if err != nil || json.Unmarshal(raw, &got) != nil || got.AuthIndex != info.Index {
			continue
		}
		file := gjson.ParseBytes(got.JSON)
		if !file.IsObject() || !uniqueFields(file) || file.Get("type").String() != info.Provider ||
			file.Get("auth_mode").String() != "business_licensed_enterprise" || file.Get("project_id").String() != project ||
			file.Get("disabled").Exists() && file.Get("disabled").Type != gjson.False {
			continue
		}
		valid := true
		for key, want := range map[string]string{
			"provider": info.Provider, "authMode": "business_licensed_enterprise",
			"quota_project": project, "quotaProject": project, "projectId": project, "project": project,
		} {
			if value := file.Get(key); value.Exists() && value.String() != want {
				valid = false
			}
		}
		if !valid {
			continue
		}
		logins[project] = info
		token := file.Get("access_token")
		if token.Type == gjson.String && !strings.ContainsAny(token.Str, " \r\n\t") {
			tokens[project] = token.Str
			authenticated[project] = token.Str != ""
		}
	}
	if ctx.Err() != nil {
		return nil
	}
	var requests []projectRequest
	for project, access := range state.VerifyProjects(logins, authenticated) {
		if tokens[project] == "" {
			state.ObserveProject(access, core.ProjectQuota{State: "unauthenticated", ReadAt: time.Now().UTC()})
			continue
		}
		requests = append(requests, projectRequest{access, logins[project], tokens[project]})
	}
	return requests
}

// Share the worker limit, shutdown and deadline handling of ordinary reads.
// No project enters the seat or admission maps. The result belongs only to
// the project, never to the other sign-ins which happen to name it.
func (p *quotaReads) scheduleProject(req projectRequest, until time.Time) *quotaRead {
	info := req.login
	key := pollScope{provider: info.Provider, account: info.ProjectID}
	if active := p.active[key]; active != nil {
		active.extend(until)
		return active
	}
	if !due(p.polledAt[key], time.Now(), minRepoll) {
		return nil
	}
	job := &quotaRead{scope: key, until: until, done: make(chan struct{})}
	p.active[key] = job
	p.wg.Go(func() {
		defer close(job.done)
		defer func() {
			p.mu.Lock()
			delete(p.active, key)
			p.polledAt[key] = time.Now()
			p.mu.Unlock()
		}()
		select {
		case p.workers <- struct{}{}:
			defer func() { <-p.workers }()
		case <-p.ctx.Done():
			return
		}
		p.mu.Lock()
		expired := job.expired()
		p.mu.Unlock()
		if current, ok := state.ObservedHeld(info.ID); !ok || !current.SameSignIn(info) || expired || p.ctx.Err() != nil {
			return
		}
		endpoint := "https://businessaicode.googleapis.com/v1alpha:fetchQuotaStatus?parent=" + url.QueryEscape("projects/"+info.ProjectID)
		body, status, err := httpGet(p.ctx, endpoint, map[string][]string{
			"Authorization":       {"Bearer " + req.token},
			"X-Goog-User-Project": {info.ProjectID},
		})
		q := core.ProjectQuota{State: "temporary", ReadAt: time.Now().UTC()}
		if err == nil {
			switch status {
			case 401:
				q.State = "unauthenticated"
			case 403:
				q.State = "denied"
			case 404, 501:
				q.State = "unsupported"
			case 200:
				decodeBusiness(body, &q)
			}
		}
		state.ObserveProject(req.access, q)
	})
	return job
}

var bucketName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$`)
var bucketWindow = regexp.MustCompile(`^[1-9][0-9]{0,4}[smhdw]$`)

func decodeBusiness(body []byte, q *core.ProjectQuota) {
	if !json.Valid(body) {
		return
	}
	root := gjson.ParseBytes(body)
	if !root.IsObject() || !uniqueFields(root) {
		return
	}
	if failure := root.Get("error"); failure.Exists() {
		switch failure.Get("status").String() {
		case "UNAUTHENTICATED":
			q.State = "unauthenticated"
		case "PERMISSION_DENIED":
			q.State = "denied"
		case "UNIMPLEMENTED":
			q.State = "unsupported"
		}
		return
	}
	q.State = "partial"
	groups := root.Get("groups")
	if !groups.IsArray() {
		return
	}
	complete, expired := true, false
	seen := map[string]bool{}
	for _, group := range groups.Array() {
		buckets := group.Get("buckets")
		if !group.IsObject() || !uniqueFields(group) || !buckets.IsArray() || len(buckets.Array()) == 0 {
			complete = false
			continue
		}
		for _, b := range buckets.Array() {
			id, window := b.Get("bucketId"), b.Get("window")
			reset, err := time.Parse(time.RFC3339, b.Get("resetTime").String())
			bucket, known := readBucket(b)
			if !known || !b.IsObject() || !uniqueFields(b) || id.Type != gjson.String || !bucketName.MatchString(id.Str) || !bucketWindow.MatchString(window.Str) || err != nil {
				complete = false
				continue
			}
			if !reset.After(q.ReadAt) {
				expired, complete = true, false
				continue
			}
			key := id.Str + "/" + window.Str
			if seen[key] {
				q.Buckets = nil
				return
			}
			seen[key] = true
			bucket.Bucket, bucket.Window, bucket.Reset = id.Str, window.Str, reset
			q.Buckets = append(q.Buckets, bucket)
		}
	}
	if expired && len(q.Buckets) == 0 {
		q.State = "stale"
	} else if complete && len(q.Buckets) > 0 {
		q.State = "fresh"
	}
}

// readBucket reads what a bucket reports: a fraction left, a count left (the provider names no
// unit for it) or that the provider disabled it, which no remainder outranks. Anything else is not
// a reading.
func readBucket(b gjson.Result) (core.ProjectBucket, bool) {
	fraction, amount, disabled := b.Get("remainingFraction"), b.Get("remainingAmount"), b.Get("disabled")
	if disabled.Exists() && !disabled.IsBool() || fraction.Exists() && amount.Exists() {
		return core.ProjectBucket{}, false
	}
	switch {
	case disabled.Bool():
		return core.ProjectBucket{Metric: "disabled"}, true
	case fraction.Exists():
		if fraction.Type != gjson.Number || fraction.Float() < 0 || fraction.Float() > 1 {
			return core.ProjectBucket{}, false
		}
		left := fraction.Float()
		return core.ProjectBucket{Metric: "share", Remaining: &left}, true
	case amount.Exists():
		count, err := strconv.ParseInt(amount.String(), 10, 64)
		if amount.Type != gjson.String && amount.Type != gjson.Number || err != nil || count < 0 || count > 1<<53 {
			return core.ProjectBucket{}, false
		}
		left := float64(count)
		return core.ProjectBucket{Metric: "amount", Remaining: &left}, true
	}
	return core.ProjectBucket{}, false
}
