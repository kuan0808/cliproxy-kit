package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	"gopkg.in/yaml.v3"
)

// The policy operations (docs/architecture.md, "Policy operations") serve the management key
// only: each answers its exact management path, so a client-key resource path never reaches one.
// None writes settings, reads quota, asks the host for its accounts or changes the state.
var policyOperations = map[string]struct {
	method string
	handle func([]byte) ([]byte, error)
}{
	"/v0/management/quota-pilot/schema":   {http.MethodGet, func([]byte) ([]byte, error) { return schemaResponse() }},
	"/v0/management/quota-pilot/validate": {http.MethodPost, validateResponse},
	"/v0/management/quota-pilot/preview":  {http.MethodPost, previewResponse},
}

// draftVerdict is the answer of validate and preview, and of either when it turns a body away: an
// error's path holds only schema names and positions, never a key or value sent.
type draftVerdict struct {
	Valid  bool              `json:"valid"`
	Digest string            `json:"digest,omitempty"`
	Policy *policy.Effective `json:"effective,omitempty"`
	// Timing is what a valid draft's polling interval sets beside it.
	Timing   *core.Timing      `json:"timing,omitempty"`
	Warnings []*policy.Problem `json:"warnings"`
	Errors   []*policy.Problem `json:"errors"`
	Preview  *draftPreview     `json:"preview,omitempty"`
}

// draftPreview is a named request as the pick would meet it now under a draft: the decision, the
// stop it comes to, if any, and what the real pick would also do. The preview does none of it.
type draftPreview struct {
	RoutesEnding    int                `json:"routes_ending"`
	RoutesSuspended int                `json:"routes_suspended"`
	RoutesResuming  int                `json:"routes_resuming"`
	Shared          []string           `json:"shared,omitempty"`
	ContextFallback *core.ContextLimit `json:"context_fallback,omitempty"`
	Events          core.Events        `json:"events"`
	Running         core.Simulation    `json:"running"`
	SnapshotID      string             `json:"snapshot_id"`
	GeneratedAt     time.Time          `json:"generated_at"`
	Request         previewRequest     `json:"request"`
	// Replacement is the walk of the requested model's own replacement order; Decision is the pick
	// of the model that would run, the replacement's when the walk chose one.
	Replacement core.Replacement `json:"replacement"`
	Decision    core.Decision    `json:"decision"`
	Stop        *previewStop     `json:"stop"`
	Effects     []string         `json:"effects"`
	Context     previewContext   `json:"context"`
	// Reminder is the draft's early reminder threshold, when it sets one, with why it sends nothing.
	Reminder *previewReminder `json:"reminder,omitempty"`
}

// previewReminder is a reminder threshold a draft keeps: no reminder exists in this build.
type previewReminder struct {
	BelowPercent int    `json:"below_percent"`
	Code         string `json:"code"`
	Reason       string `json:"reason"`
}

// previewContext is the requested model's context window under the draft and, for a request that
// names its size, what a fit check would count for it: the conversation and room for the answer.
type previewContext struct {
	core.ContextLimit
	NeedTokens *int64 `json:"need_tokens,omitempty"`
}

// previewRequest names a request without any of its content.
type previewRequest struct {
	Provider    string `json:"provider"`
	Model       string `json:"model"`
	Client      string `json:"client"`
	Format      string `json:"format"`
	Purpose     string `json:"purpose"`
	Session     string `json:"session,omitempty"`
	MaxOutput   *int64 `json:"max_output,omitempty"`
	InputTokens *int64 `json:"input_tokens,omitempty"`
}

// previewStop is why the pick cannot simply proceed: host_selects when quota-pilot leaves the
// request to the proxy, unqualified_stop when every account it could use rests or is used up and,
// no stop being qualified (docs/adr/0014), the pick still sends the request to the chosen one, and
// route_suspended or route_unfit when the session's held route cannot run the turn, which is then
// stopped before any account is picked.
type previewStop struct {
	Code    string            `json:"code"`
	Params  map[string]string `json:"params,omitempty"`
	RetryAt time.Time         `json:"retry_at,omitzero"`
}

// Effects the real pick has beyond choosing.
const (
	effectReadQuota = "read_quota"    // it reads quota first, which can change the choice
	effectBind      = "bind_session"  // it binds the new session to the account chosen
	effectReplace   = "replace_model" // it runs the replacement; the session's route starts on its success
)

// Names a body may never carry, wherever they appear outside the policy: secrets and conversation
// data. Any other unknown name is turned away as unknown_field.
var (
	secretFields       = []string{"api_key", "apikey", "authorization", "access_token", "refresh_token", "id_token", "token", "key", "management_key", "password", "secret", "cookie", "headers", "credentials"}
	conversationFields = []string{"messages", "input", "contents", "system", "prompt", "instructions", "tools", "body", "conversation", "history"}
	previewFormats     = []string{"claude", "openai", "openai-response", "gemini", "codex", "antigravity", "interactions"}
	previewProvider    = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,47}$`)
)

const maxInputTokens = 2147483647

func schemaResponse() ([]byte, error) {
	defaults := policy.Defaults()
	cfg := state.Config()
	active := activePolicy{Status: cfg.Policy, Effective: cfg.Effective, File: cfg.Rejected}
	return jsonResponse(http.StatusOK, map[string]any{
		"schema_version": 1,
		"schema":         policy.Schema(),
		"defaults":       map[string]any{"policy": defaults.Effective, "digest": defaults.Digest},
		"locales":        policy.Locales(),
		"capabilities":   map[string]any{"validate": true, "preview": true, "options": policy.Capabilities()},
		"server":         map[string]string{"version": version, "boot_id": state.BootID()},
		"active":         active,
	})
}

// A rejected reload leaves the file's policy to edit when the editor can hold all of it, its
// rejected value included, and the last good revision, payer rules included, otherwise.
type activePolicy struct {
	policy.Status
	Effective *policy.Effective `json:"effective,omitempty"`
	File      json.RawMessage   `json:"file,omitempty"`
}

func validateResponse(body []byte) ([]byte, error) {
	draft, _, status, problem := readDraft(body, false)
	if problem != nil {
		return rejected(status, problem)
	}
	rev, problems := policy.Compile(draft)
	if problems != nil {
		return rejected(http.StatusUnprocessableEntity, problems...)
	}
	return jsonResponse(http.StatusOK, accepted(rev, draft))
}

func previewResponse(body []byte) ([]byte, error) {
	draft, request, status, problem := readDraft(body, true)
	if problem != nil {
		return rejected(status, problem)
	}
	req, problem := readRequest(request)
	if problem != nil {
		return rejected(http.StatusBadRequest, problem)
	}
	rev, problems := policy.Compile(draft)
	if problems != nil {
		return rejected(http.StatusUnprocessableEntity, problems...)
	}
	cfg := revisionConfig(policy.Status{Digest: rev.Digest}, rev)
	named := core.DraftRequest{Provider: req.Provider, Model: req.Model, Main: req.Purpose == "main" && req.Client == req.Provider}
	if req.InputTokens != nil {
		named.InputTokens = int(*req.InputTokens)
	}
	named.Session = req.Session
	if req.MaxOutput != nil {
		named.MaxOutput = int(*req.MaxOutput)
	}
	simulation, running, at := state.CompareDraft(cfg, named)
	d, walk := simulation.Decision, simulation.Replacement
	v := accepted(rev, draft)
	v.Preview = &draftPreview{
		RoutesEnding:    simulation.RoutesEnding,
		RoutesSuspended: simulation.RoutesSuspended,
		RoutesResuming:  simulation.RoutesResuming,
		Shared:          simulation.Shared,
		ContextFallback: simulation.ContextFallback,
		Events:          simulation.Events,
		Running:         running,
		SnapshotID:      state.BootID() + ":" + strconv.FormatInt(at.UnixNano(), 10),
		GeneratedAt:     at.UTC(),
		Request:         req,
		Replacement:     walk,
		Decision:        d,
		Stop:            stopOf(d),
		Effects:         effectsOf(d, walk),
		Context:         previewContext{ContextLimit: simulation.Context},
	}
	if req.InputTokens != nil || req.MaxOutput != nil || req.Session != "" {
		need := int64(simulation.Need)
		v.Preview.Context.NeedTokens = &need
	}
	if n := rev.Transfer.RemindBelowPercent; n > 0 {
		v.Preview.Reminder = &previewReminder{n, "reminder_unavailable", "early reminders are not available in this build: none is sent"}
	}
	return jsonResponse(http.StatusOK, v)
}

// accepted is the verdict on a valid draft: its effective policy and digest, and what it names
// that the proxy does not hold (core.OrderWarnings), as read from the state, which it leaves as is.
func accepted(rev policy.Revision, draft *yaml.Node) draftVerdict {
	warnings := state.OrderWarnings(rev.AccountOrder)
	warnings = append(warnings, state.ReplacementWarnings(revisionConfig(policy.Status{}, rev), policy.ReplacementSources(draft))...)
	if warnings == nil {
		warnings = []*policy.Problem{}
	}
	timing := revisionConfig(policy.Status{}, rev).Timing()
	return draftVerdict{Valid: true, Digest: rev.Digest, Policy: &rev.Effective, Timing: &timing, Warnings: warnings, Errors: []*policy.Problem{}}
}

func rejected(status int, problems ...*policy.Problem) ([]byte, error) {
	return jsonResponse(status, draftVerdict{Warnings: []*policy.Problem{}, Errors: problems})
}

func jsonResponse(status int, doc any) ([]byte, error) {
	body, errMarshal := json.Marshal(doc)
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(status, body)
}

// readDraft takes a JSON body {schema_version: 1, policy: {...}}, with request beside them for a
// preview, and answers the policy and request nodes for the compiler, or why the body is turned
// away and with what status.
func readDraft(body []byte, preview bool) (draft, request *yaml.Node, status int, problem *policy.Problem) {
	root, status, problem := readBody(body)
	if problem != nil {
		return nil, nil, status, problem
	}
	var version *yaml.Node
	names, fields, problem := fieldsOf(root, "body")
	if problem != nil {
		return nil, nil, http.StatusBadRequest, problem
	}
	for _, name := range names {
		value := fields[name]
		switch {
		case name == "schema_version":
			version = value
		case name == "policy":
			draft = value
		case name == "request" && preview:
			request = value
		default:
			return nil, nil, http.StatusBadRequest, &policy.Problem{Path: "body", Code: refusal(name)}
		}
	}
	switch problem = checkVersion(version); {
	case problem != nil:
	case draft == nil:
		problem = &policy.Problem{Path: "policy", Code: "required"}
	case preview && request == nil:
		problem = &policy.Problem{Path: "request", Code: "required"}
	}
	if problem != nil {
		return nil, nil, http.StatusBadRequest, problem
	}
	return draft, request, http.StatusOK, nil
}

// readBody reads a JSON body of at most policy.MaxBytes holding one object.
func readBody(body []byte) (*yaml.Node, int, *policy.Problem) {
	switch {
	case len(body) > policy.MaxBytes:
		return nil, http.StatusRequestEntityTooLarge, &policy.Problem{Path: "body", Code: "too_large"}
	case !json.Valid(body):
		return nil, http.StatusBadRequest, &policy.Problem{Path: "body", Code: "invalid_json"}
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	root, err := jsonNode(dec)
	if err != nil || root.Kind != yaml.MappingNode {
		return nil, http.StatusBadRequest, &policy.Problem{Path: "body", Code: "expected_object"}
	}
	return root, http.StatusOK, nil
}

// checkVersion requires schema_version 1.
func checkVersion(version *yaml.Node) *policy.Problem {
	switch {
	case version == nil:
		return &policy.Problem{Path: "schema_version", Code: "required"}
	case version.Kind != yaml.ScalarNode || version.ShortTag() != "!!int" || version.Value != "1":
		return &policy.Problem{Path: "schema_version", Code: "unsupported_version"}
	}
	return nil
}

// jsonNode reads one JSON value as the node the policy compiler takes, keeping key order and
// repeated keys for it to judge. JSON escapes are decoded as JSON defines them, which YAML's
// parser does not do for every one. A number is an integer when written without a fraction or
// exponent.
func jsonNode(dec *json.Decoder) (*yaml.Node, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	scalar := func(tag, value string) *yaml.Node {
		return &yaml.Node{Kind: yaml.ScalarNode, Tag: tag, Value: value}
	}
	switch v := tok.(type) {
	case json.Delim:
		n := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
		if v == '{' {
			n.Kind, n.Tag = yaml.MappingNode, "!!map"
		}
		for dec.More() {
			if n.Kind == yaml.MappingNode {
				key, err := dec.Token()
				if err != nil {
					return nil, err
				}
				n.Content = append(n.Content, scalar("!!str", key.(string)))
			}
			item, err := jsonNode(dec)
			if err != nil {
				return nil, err
			}
			n.Content = append(n.Content, item)
		}
		_, err = dec.Token() // the closing delimiter
		return n, err
	case string:
		return scalar("!!str", v), nil
	case json.Number:
		if strings.ContainsAny(string(v), ".eE") {
			return scalar("!!float", string(v)), nil
		}
		return scalar("!!int", string(v)), nil
	case bool:
		return scalar("!!bool", strconv.FormatBool(v)), nil
	}
	return scalar("!!null", "null"), nil
}

// fieldsOf is a mapping's names in order and its values by name; a duplicate or a name that is no
// string turns it away.
func fieldsOf(n *yaml.Node, path string) ([]string, map[string]*yaml.Node, *policy.Problem) {
	var names []string
	fields := map[string]*yaml.Node{}
	for i := 0; i+1 < len(n.Content); i += 2 {
		k := n.Content[i]
		if k.Kind != yaml.ScalarNode || k.ShortTag() != "!!str" {
			return nil, nil, &policy.Problem{Path: path, Code: "invalid_key"}
		}
		if _, dup := fields[k.Value]; dup {
			return nil, nil, &policy.Problem{Path: path, Code: "duplicate_key"}
		}
		names = append(names, k.Value)
		fields[k.Value] = n.Content[i+1]
	}
	return names, fields, nil
}

// refusal is the code an unknown name gets: secret_data and conversation_data say what may never
// be sent; the name itself is never repeated back.
func refusal(name string) string {
	name = strings.ToLower(name)
	switch {
	case slices.Contains(secretFields, name):
		return "secret_data"
	case slices.Contains(conversationFields, name):
		return "conversation_data"
	}
	return "unknown_field"
}

// readRequest checks a preview's named request: provider, model, client, format and purpose, and
// at most its size in input tokens.
func readRequest(n *yaml.Node) (previewRequest, *policy.Problem) {
	var req previewRequest
	if n.Kind != yaml.MappingNode {
		return req, &policy.Problem{Path: "request", Code: "expected_object"}
	}
	names, fields, problem := fieldsOf(n, "request")
	if problem != nil {
		return req, problem
	}
	sizes := map[string]**int64{"input_tokens": &req.InputTokens, "max_output": &req.MaxOutput}
	text := map[string]*string{"session": &req.Session, "provider": &req.Provider, "model": &req.Model, "client": &req.Client, "format": &req.Format, "purpose": &req.Purpose}
	for _, name := range names {
		value, path := fields[name], "request."+name
		if target, ok := text[name]; ok {
			if value.Kind != yaml.ScalarNode || value.ShortTag() != "!!str" {
				return req, &policy.Problem{Path: path, Code: "expected_string"}
			}
			*target = value.Value
			continue
		}
		if sizes[name] == nil {
			return req, &policy.Problem{Path: "request", Code: refusal(name)}
		}
		if value.Kind != yaml.ScalarNode || value.ShortTag() != "!!int" {
			return req, &policy.Problem{Path: path, Code: "expected_integer"}
		}
		tokens, err := strconv.ParseInt(value.Value, 10, 64)
		if err != nil || tokens < 0 || tokens > maxInputTokens || name == "max_output" && tokens == 0 {
			return req, &policy.Problem{Path: path, Code: "out_of_range"}
		}
		*sizes[name] = &tokens
	}
	for _, name := range []string{"provider", "model", "client", "format", "purpose"} {
		if fields[name] == nil {
			return req, &policy.Problem{Path: "request." + name, Code: "required"}
		}
	}
	switch {
	case fields["session"] != nil && (strings.TrimSpace(req.Session) == "" || len(req.Session) > 512 || strings.IndexFunc(req.Session, unicode.IsControl) >= 0):
		return req, &policy.Problem{Path: "request.session", Code: "invalid_name"}
	case !previewProvider.MatchString(req.Provider):
		return req, &policy.Problem{Path: "request.provider", Code: "invalid_name"}
	case utf8.RuneCountInString(req.Model) > 200 || policy.ModelKey(req.Model) == "" ||
		strings.IndexFunc(req.Model, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) || r == '*' }) >= 0:
		return req, &policy.Problem{Path: "request.model", Code: "invalid_name"}
	case !slices.Contains(previewFormats, req.Format):
		return req, &policy.Problem{Path: "request.format", Code: "invalid_choice"}
	case !slices.Contains([]string{core.ClientClaude, core.ClientCodex, core.ClientOther}, req.Client):
		return req, &policy.Problem{Path: "request.client", Code: "invalid_choice"}
	case req.Client != core.ClientOf(req.Format):
		return req, &policy.Problem{Path: "request.client", Code: "format_mismatch"}
	case req.Purpose != "main" && req.Purpose != "side":
		return req, &policy.Problem{Path: "request.purpose", Code: "invalid_choice"}
	}
	return req, nil
}

func stopOf(d core.Decision) *previewStop {
	if d.Outcome == core.OutcomeStop {
		return &previewStop{Code: d.Stop.Code, Params: map[string]string{"cause": d.ReasonCode, "provider": d.Stop.Provider, "model": d.Stop.Model, "leave": d.Params["leave"]}}
	}
	if d.Outcome == core.OutcomeHost {
		return &previewStop{Code: core.DecisionHost, Params: d.Params}
	}
	for _, r := range d.Rows {
		if r.Chosen && (r.ReasonCode == core.RankResting || r.ReasonCode == core.RankUsedUp) {
			return &previewStop{Code: "unqualified_stop", Params: map[string]string{"rank": r.ReasonCode}, RetryAt: d.RetryAt}
		}
	}
	return nil
}

func effectsOf(d core.Decision, walk core.Replacement) []string {
	effects := []string{}
	if d.Outcome == core.OutcomeStop {
		return effects
	}
	if d.Model != walk.Model {
		effects = append(effects, effectReplace)
	}
	if slices.Contains(d.Uncertain, core.UncertainRead) {
		effects = append(effects, effectReadQuota)
	}
	if d.Outcome == core.OutcomePick {
		effects = append(effects, effectBind)
	}
	return effects
}
