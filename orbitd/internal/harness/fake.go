package harness

import (
	"context"
	"fmt"
	"time"

	"github.com/repath500/albireo/orbitd/internal/protocol"
)

// FakeHarness is the deterministic --fake-llm implementation used by local dev
// and end-to-end tests. It emits the same shape of events as the native harness.
type FakeHarness struct {
	Delay time.Duration
}

func (f *FakeHarness) Info() Info {
	return Info{Harness: "native", Version: "fake-v0", Capabilities: []string{"chat", "tools", "search", "subagents", "cron", "fake-llm"}}
}

func (f *FakeHarness) Stop(string) {}

func (f *FakeHarness) pause(ctx context.Context) error {
	d := f.Delay
	if d == 0 {
		d = 5 * time.Millisecond
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func (f *FakeHarness) Run(ctx context.Context, req RunRequest, emit func(protocol.RunEvent)) error {
	step := "step_fake_1"
	emit(protocol.RunEvent{Kind: "reasoning.delta", Text: "Planning a short deterministic answer.\n"})
	if err := f.pause(ctx); err != nil {
		return err
	}
	emit(protocol.RunEvent{Kind: "step.start", StepID: step, Title: "Research the request"})
	call := "call_fake_search"
	emit(protocol.RunEvent{Kind: "tool.call", CallID: call, StepID: step, Name: "web_search_exa", Input: map[string]any{"query": req.Prompt, "numResults": 2}})
	if err := f.pause(ctx); err != nil {
		return err
	}
	results := []protocol.SearchResult{
		{Title: "Albireo Orbit protocol", URL: "https://example.invalid/orbit-protocol", Snippet: "A deterministic fake search result."},
		{Title: "Orbit local development", URL: "https://example.invalid/orbit-dev", Snippet: "A second fake result for UI rendering."},
	}
	emit(protocol.RunEvent{Kind: "tool.result", CallID: call, OK: true, MS: 7, Output: map[string]any{"results": results}})
	emit(protocol.RunEvent{Kind: "search.results", CallID: call, Query: req.Prompt, Results: results})
	emit(protocol.RunEvent{Kind: "source", URL: results[0].URL, Title: results[0].Title, Index: 1})
	emit(protocol.RunEvent{Kind: "source", URL: results[1].URL, Title: results[1].Title, Index: 2})
	emit(protocol.RunEvent{Kind: "step.end", StepID: step, Status: "ok"})
	if err := f.pause(ctx); err != nil {
		return err
	}
	emit(protocol.RunEvent{Kind: "text.delta", Text: "Fake Orbit is online. "})
	if err := f.pause(ctx); err != nil {
		return err
	}
	emit(protocol.RunEvent{Kind: "text.delta", Text: fmt.Sprintf("I received %q and would normally run the native agent loop here [1][2].", req.Prompt)})
	if req.OnUsage != nil {
		req.OnUsage(protocol.Usage{InputTokens: 420, OutputTokens: 96, CostUSD: 0, BilledTo: BilledTo(req.Model)})
	}
	return nil
}
