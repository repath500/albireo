# Orbit chat UI: notes

`src/orbit-app.html`, `orbit-app.css` and `orbit-app.js` contain the chat app for an Orbit VM. They are vanilla JS and CSS, with no framework and no bundler, and `python3 build.py` builds them into `public/`. Screenshots are in `docs/orbit-refs/app-*.png`.

## What we borrowed

| Source | Pattern | Where it shows up in Orbit |
|---|---|---|
| **prompt-kit** Steps | A trigger row whose icon becomes a chevron on hover, a 2px vertical rail, open by default and collapsible. Steps can nest. | `step.start` / `step.end` with `parentId`, which render as nested `.step` rails. |
| **prompt-kit** Reasoning | Collapsible thinking that closes by itself when streaming ends. | `reasoning.delta` becomes "Thinking…". When it finishes, the label changes to "Thought for Ns" and the section collapses. |
| **prompt-kit** Tool | A tool card, collapsed by default, showing input, output, state (running/done/error) and a duration. | Every `tool.call` / `tool.result`, with specialised bodies (see below). |
| **prompt-kit** Source | Source chips with a favicon letter and the domain. | The sources strip under the answer and `[n]` citation pills inside it. |
| **Claude.ai / ChatGPT** | When the answer arrives, the work steps collapse into a single summary line. | "N steps · M tool calls · Xs", which can be expanded again. |
| **Perplexity** | Numbered citations tied to a sources strip. | `[n]` in the markdown links to `source` events, and a hover shows the title. |
| **assistant-ui / Vercel AI chatbot** | Messages built from parts. The Stop and Regenerate buttons trade places. Auto-scroll stops while the user is reading earlier messages, and a "jump to latest" button appears. Each thread keeps its own draft. | `RunView.apply(event)`, `[data-stop]` / regenerate in the run footer, `[data-jump]`, and the `orbit.draft.<thread>` key in localStorage. |

The layout of the sidebar, greeting and composer follows `chat-ui-ref.png` and `composer-ref.png`. The palette is Albireo's own: dark navy for the dark theme (the default) and paper for the light theme, with gold and blue accents. The fonts are Newsreader, Inter Tight and Martian Mono.

## Specialised renderers

| Event or tool | How it renders |
|---|---|
| `web_search_exa` | A results list. |
| `crawling_exa` | Pages read, with the character count of each. |
| `browser.screenshot` | A thumbnail that opens in a lightbox. |
| `shell.exec` | A terminal block showing stdout, stderr and the exit code. |
| `fs.write` / `file.write` | File chips that open a viewer. |
| `subagent.*` | A grid of agent cards, each with its model pair and a live timer. |
| `cron.created` | A card showing the schedule in human-readable form, plus a toast. The sidebar refreshes. |
| `error` | An inline error box. |

A footer appears on every run. It shows the model, tokens in and out, cost, duration and `billedTo`, and has Copy and Regenerate buttons.

## Protocol assumptions (not specified in ORBIT_PROTOCOL.md)

- `threads.get` returns `{ messages: [ {role:"user", text, attachments, at, via?}, {role:"assistant", runId, model, startedAt, events: RunEvent[], end?: {status, usage}} ] }`.
- `crons.list` items have the shape `{id, name, schedule, prompt, model, channel?, enabled, lastRun?: {at, status}}`.
- `files.list` items have the shape `{name, type: "dir"|"file", size, note, path}`.
- `secrets.list` items have the shape `{name, last4, updatedAt}`. Secret values are never read back.
- `channels.list` items have the shape `{kind, connected, account?}`.
- `run.start` may include `via: "cron"` and `userText`, so a run that a cron started shows up in its thread and is not mistaken for a run the user just sent.

## Transport and the mock VM

- **The real transport** uses REST under `/api/orbit/*` (with credentials) and the WebSocket at `/api/orbit/tunnel`. RPCs time out after 20 seconds. Reconnects use exponential backoff from 1s to 30s with jitter. While the connection is down, a "VM offline · retrying in Ns" banner appears, with a Retry button.
- **Mock VM**: add `?mock=1`. On `localhost` or `127.0.0.1`, the app also falls back to the mock automatically when `/api/orbit/vm` can't be reached. In production, a 404 response shows "Launch your VM" and a 401 or 403 redirects to `signin.html`.
  - Short messages get a short reply.
  - Anything else runs the full research script: search, crawl, two sub-agents, a 403 followed by a fallback, a screenshot, a shell command, a file write, a new cron, sources, and then a streamed answer.
  - In the dev console, `orbitMock.offline()` and `orbitMock.online()` simulate losing and regaining the tunnel.
