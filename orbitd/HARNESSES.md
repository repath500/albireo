# orbitd harness adapters

`orbitd` exposes one Orbit `RunEvent` stream regardless of the harness selected
for a VM. The built-in `native` harness is the reference implementation; the
other adapters launch the harness's documented non-interactive interface in
`/workspace`, parse structured output where available, and stop the child
process for `chat.stop`.

## Interface matrix

| Harness | Invocation used by orbitd | Structured surface | Fidelity today | Known gaps |
|---|---|---|---|---|
| `native` | in-process Go agent loop against `$ALBIREO_BASE_URL/v1/chat/completions` | Orbit-native events directly | Full streaming text/reasoning, Exa search/crawl, shell, filesystem, cron, parallel subagents, usage | Attachments are names only; browser tools are not implemented; cost is whatever Fusion returns (otherwise zero) |
| `hermes` | `hermes chat --oneshot --format stream-json --model <model> -q <prompt>` | JSONL: `text`, `tool_use`, `tool_result`, terminal `result` | Text deltas, tool call/result, error, token usage | No reasoning event in the documented stream yet; tool results have no stable ID, so orbitd correlates by most recent tool name |
| `openclaw` | `openclaw agent --local --agent main --message <prompt> --model <model> --json --timeout 600` | JSON output from local agent | Terminal reply/text plus common error shapes | The exact stable JSON schema is version-dependent. Tool/event mapping falls back to text until the installed version's schema is pinned and tested |
| `goose` | `goose run --no-session --output-format stream-json --model <model> -t <prompt>` | JSONL `message`/`notification`/`error`/`complete`; message blocks include text, thinking, toolRequest/toolResponse | Text/thinking fragments, tool request/response, terminal total token count when present | Goose fragments can be cumulative or deltas depending on version; orbitd uses a prefix heuristic. `complete` exposes only total tokens, so input/output split is unavailable |
| `opencode` | `opencode run --format json --model <model> <prompt>` | JSONL `step_start`, `text`, `reasoning`, `tool_use`, `step_finish`, `error` | Steps, cumulative text/reasoning coalescing, paired tool call/result, token and cost usage | Server API would be richer than one-shot CLI; session continuity across Orbit threads is not yet implemented |
| `pi` | `pi --mode json --model <model> -- <prompt>` | JSONL session events, including `message_update`, `tool_execution_start/end` | Text/reasoning deltas, tool start/end, turn steps | Pi has a long-lived RPC mode that would support true session resume/cancellation; this adapter currently uses one process per run and kill-based cancellation |
| `fx` | `fx ask --json -- <prompt>` | One final JSON object with `final_output`, `usage`, `tool_calls` | Final output, summarized tool calls, input/output token usage | `fx acp` is the richer bidirectional surface; one-shot JSON is not streaming, so intermediate progress is unavailable. Model selection is left to fx config because `fx ask --model` is not documented |

Every command can be overridden on a VM with `ORBITD_<HARNESS>_CMD`, for example
`ORBITD_GOOSE_CMD="goose run --no-session -q -t"`. The prompt placeholder is
appended by orbitd when absent. Overrides are intended for image bring-up, not
as a stable user API.

## Adapter behavior

- The process working directory is always `/workspace`.
- Prompt arguments are passed as argv entries, not interpolated through a shell.
- stdout is reserved for harness output. In JSON modes orbitd parses it; in
  plain-text mode each line becomes `text.delta`. stderr becomes collapsible
  `reasoning.delta` diagnostic text.
- Structured tool events use the harness's tool names. The Orbit UI specially
  renders the protocol's well-known names, but unknown harness tools remain
  visible as generic tool rows.
- Cancellation uses context cancellation plus process kill. Harnesses with RPC
  or ACP modes (Pi, fx, OpenCode) can later implement graceful session cancel.
- Usage is mapped to `billedTo` by Orbit model name: `mira` never bills against
  the allowance, `byok/…` is BYOK, and other Fusion models default to
  `allowance` until the Worker supplies more exact metering.

## Production work still needed

1. Pin exact harness versions in the VM image and golden-test every JSON schema.
2. Move OpenCode from one-shot CLI to its authenticated local server API.
3. Move Pi and fx to RPC/ACP sessions so threads can be resumed and stopped gracefully.
4. Pin and test OpenClaw's JSON schema, then replace the permissive fallback parser.
5. Add native persistent Chromium/browser tools (`browser.navigate`, `browser.screenshot`).
6. Implement real Telegram/Slack/Discord delivery adapters behind the existing cron delivery hook.
7. Bake pinned Albireo Fusion provider configuration into every external harness image preset; orbitd passes the requested model, but each harness still needs its provider/key mapping to trust `ALBIREO_VM_KEY`.
