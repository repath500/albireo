// Workspace harness: True Dual-Context Fusion. The Lead keeps a clean strategic context (user prompts,
// workspace summary, delegation briefs, handoff receipts); the Sidekick keeps a warm tactical context
// (briefs + raw edit/test iterations). Each has its own byte-stable system prompt and tool list, so
// both prompt caches stay hot. Routing combines the gateway router (stumble / stall / spin, with
// session affinity), verification outcomes from real commands, user steering, and an optional Lead
// diff sign-off. Subagents run the same harness on their own contexts (and worktrees).
import { decideRoute, leadDiagnosisBudget, type SessionAffinity } from "../gateway";
import { computeTelemetry, type CallTelemetry, type UpstreamUsage } from "../telemetry";
import {
  briefFromPrompt, buildLlmRequest, classifyCommandOutcome, compactContext, contextChars, isContextLengthFailure, nextAffinity, normalizeBrief, planToolBatches,
  truncateOldestTurns,
  EMPTY_VERIFICATION_STATE, renderBrief, renderReceipt, tailLines, updateVerificationState, verificationRoute,
  type AccumulatedToolCall, type ChatMessage, type DelegationBrief, type Dial, type Effort, type FusionRole, type HandoffReceipt,
  type LlmCallPlan, type LlmResult, type ReceiptStatus, type SpendGuard, type StreamDelta, type ToolDef, type Verification,
  type VerificationState,
} from "./fusion";
import { execWebTool } from "./chat";
import type { SearchClient } from "./search";
import { BASE_REF, diffStat, NO_SHELL_MESSAGE, sanitizePath, scopedSandbox, type ChangedFile, type SandboxRuntime } from "./sandbox";
import {
  RunControl, SubagentManager, SUBAGENT_ROLES, type ControlCommand, type PairRef, type RoutingMode, type SubagentPolicy,
  type SubagentRecord, type SubagentRole,
} from "./subagents";

/* ====================================================================================
 * Tools (module constants → byte-stable schemas)
 * ==================================================================================== */

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, ...(required.length ? { required } : {}) } },
});
const S = (description: string) => ({ type: "string", description });
const N = (description: string) => ({ type: "integer", description });
const A = (description: string) => ({ type: "array", items: { type: "string" }, description });

export const TOOL_DEFS: Record<string, ToolDef> = {
  list_files: fn("list_files", "List file paths in the workspace (optionally filtered by a glob).", { glob: S("Optional glob, e.g. src/**/*.ts") }),
  glob_files: fn("glob_files", "Find files whose path matches a glob pattern.", { pattern: S("Glob pattern, e.g. **/*.test.ts") }, ["pattern"]),
  rg_search: fn("rg_search", "Search file contents (ripgrep on VMs). Returns path:line: text hits.", {
    query: S("Text or regex to search for"), glob: S("Optional glob to restrict files"), regex: { type: "boolean", description: "Treat query as a regex" },
  }, ["query"]),
  read_file: fn("read_file", "Read a file, optionally a line range (1-based, inclusive). Use ranges for large files.", {
    path: S("Relative file path"), start_line: N("First line to read"), end_line: N("Last line to read"),
  }, ["path"]),
  write_file: fn("write_file", "Create or overwrite a file with complete contents.", { path: S("Relative file path"), content: S("Complete new file contents") }, ["path", "content"]),
  edit_file: fn("edit_file", "Replace one exact, unique snippet of an existing file. Prefer this over write_file for small changes.", {
    path: S("Relative file path"), old_str: S("Exact text to replace; must occur exactly once"), new_str: S("Replacement text"),
  }, ["path", "old_str", "new_str"]),
  multi_edit: fn("multi_edit", "Apply several exact-snippet edits (possibly across files) atomically: every old_str must occur exactly once against the evolving contents, or nothing is written. Use for a batch of related targeted changes.", {
    edits: {
      type: "array",
      description: "Edits to apply in order; each is validated against the result of the previous edits",
      items: {
        type: "object",
        properties: { path: S("Relative file path"), old_str: S("Exact text to replace; must occur exactly once"), new_str: S("Replacement text") },
        required: ["path", "old_str", "new_str"],
      },
    },
  }, ["edits"]),
  web_search: fn("web_search", "Search the web. Use for current events, recent facts, prices, documentation, or anything you are unsure about. Returns titles, URLs and snippets.", {
    query: S("A concise search query"), max_results: N("Number of results (1-8, default 5)"),
  }, ["query"]),
  web_fetch: fn("web_fetch", "Fetch a public web page and return its readable text (capped). Use to read a specific result or a URL the user gave.", {
    url: S("Absolute http(s) URL"),
  }, ["url"]),
  delete_file: fn("delete_file", "Delete a file.", { path: S("Relative file path") }, ["path"]),
  run_command: fn("run_command", "Run a shell command in the workspace VM. Returns exit code, stdout/stderr tails and duration.", {
    command: S("Shell command"), cwd: S("Optional relative working directory"), timeout_s: N("Timeout in seconds (default 120, max 600)"),
  }, ["command"]),
  run_tests: fn("run_tests", "Run the project's tests (auto-detects npm/pnpm/yarn/pytest/go/cargo) or a given test command.", {
    command: S("Optional explicit test command"), pattern: S("Optional test name / file filter"),
  }),
  git_status: fn("git_status", "Show changed files in the workspace (git status).", {}),
  git_diff: fn("git_diff", "Show the unified diff of uncommitted changes, optionally for one path.", { path: S("Optional relative file path") }),
  delegate_to_sidekick: fn("delegate_to_sidekick", "Hand a well-scoped implementation task to the fast Sidekick model. You get a handoff receipt (diff stat, changed files, test summary, failing tail) when it finishes or escalates.", {
    goal: S("What to achieve, precisely"), acceptance_criteria: A("Checks that define done"), target_files: A("Files to change or read first"),
    constraints: A("Things not to do / conventions to keep"), verify_command: S("Command that proves the work, e.g. npm test"),
  }, ["goal"]),
  report_to_lead: fn("report_to_lead", "Finish your delegated task and report back to the Lead.", {
    status: { type: "string", enum: ["completed", "blocked"], description: "completed when acceptance criteria are met; blocked otherwise" },
    summary: S("One short paragraph: what you changed and how you verified it"), blocker: S("If blocked: what is in the way"),
  }, ["status", "summary"]),
  spawn_subagent: fn("spawn_subagent", "Start a subagent with its own context. explorer: read-only code mapping on the fast model; builder: edits in an isolated git worktree, merged back on success; verifier: fresh-context test run; reviewer: fresh-context diff review.", {
    role: { type: "string", enum: ["explorer", "builder", "verifier", "reviewer"] },
    brief: S("The task for the subagent"), target_files: A("Files in scope"), acceptance_criteria: A("Checks that define done"),
    verify_command: S("Optional command that proves the work"), worktree: { type: "boolean", description: "Builders: isolate edits in a git worktree (default true)" },
    pair: S("Optional Albireo pair id to use instead of the session pair"), effort: { type: "string", enum: ["low", "medium", "high"] },
  }, ["role", "brief"]),
  wait_subagents: fn("wait_subagents", "Wait for subagents to finish and return their handoff receipts.", { ids: A("Subagent ids (default: all)"), timeout_s: N("Max seconds to wait (default 900)") }),
  message_subagent: fn("message_subagent", "Send steering guidance to a running subagent.", { id: S("Subagent id"), message: S("Guidance") }, ["id", "message"]),
  cancel_subagent: fn("cancel_subagent", "Stop a subagent and discard its worktree.", { id: S("Subagent id") }, ["id"]),
  create_pull_request: fn("create_pull_request", "Commit the workspace changes to a new branch on GitHub and open a pull request (done host-side; no credentials enter the VM).", {
    title: S("PR title"), body: S("PR description"), branch: S("Optional branch name"), draft: { type: "boolean", description: "Open as draft" },
  }, ["title"]),
};

const TOOL_ORDER = Object.keys(TOOL_DEFS);
export const CORE_READ = ["list_files", "glob_files", "rg_search", "read_file", "git_status", "git_diff"];
export const CORE_EDIT = ["write_file", "edit_file", "delete_file", "multi_edit"];
export const WEB_TOOL_NAMES = ["web_search", "web_fetch"];
export const CORE_RUN = ["run_command", "run_tests"];
export const SUBAGENT_TOOLS = ["spawn_subagent", "wait_subagents", "message_subagent", "cancel_subagent"];

export function toolset(names: Iterable<string>): ToolDef[] {
  const want = new Set(names);
  return TOOL_ORDER.filter((n) => want.has(n)).map((n) => TOOL_DEFS[n]);
}

/* ====================================================================================
 * System prompts (pure functions of stable session settings → byte-stable)
 * ==================================================================================== */

export interface PromptProfile {
  agent: "lead" | "sidekick" | SubagentRole;
  shell: boolean;
  policy: SubagentPolicy;
  canDelegate: boolean;
}

export function systemPrompt(p: PromptProfile): string {
  const env = p.shell
    ? "The workspace is a real Linux VM with git: use run_command / run_tests to build and verify, rg_search / glob_files / ranged read_file to navigate."
    : "The workspace is an instant file sandbox without a shell: you can read, search and edit files but cannot run commands.";
  const style = "Before each batch of tool calls, say in one short sentence what you are about to do. Read files before editing them; prefer edit_file for targeted changes.";
  const ctx = "A <workspace_context> message describes the repository; it may be stale after edits, so re-read files you change.";
  switch (p.agent) {
    case "lead": {
      const lines = [
        "You are the Lead engineer of an Albireo Fusion pair working in a cloud coding workspace.",
        env,
        ctx,
        p.canDelegate
          ? "You plan, diagnose and review. Delegate well-scoped implementation work to the fast Sidekick with delegate_to_sidekick and a precise brief (goal, acceptance criteria, target files, constraints, verify command). You receive a handoff receipt when it finishes or escalates. Edit directly only when a fix is small or subtle."
          : "Do the work directly with the tools.",
      ];
      if (p.policy !== "single") {
        lines.push(
          "For independent parallel work use spawn_subagent (explorer: read-only mapping; builder: edits in an isolated worktree; verifier: fresh-context tests; reviewer: fresh-context diff review), then wait_subagents to collect receipts.",
        );
        if (p.policy === "parallel") lines.push("Prefer fanning out independent changes to parallel builder subagents, and always finish with an independent verifier subagent.");
      }
      lines.push(style, "Finish with a concise summary for the user of what changed and anything they should check.");
      return lines.join("\n");
    }
    case "sidekick":
      return [
        "You are the Sidekick of an Albireo Fusion pair: a fast implementer working from the Lead's delegation brief.",
        env,
        ctx,
        "Execute the brief exactly; do not redesign. Run the verify command when one is given and fix mechanical errors yourself.",
        "When done, call report_to_lead with status completed and a one-paragraph summary. If the brief is wrong or you are stuck, report status blocked with the blocker.",
        style,
      ].join("\n");
    case "explorer":
      return ["You are an Explorer subagent: map the code to answer the brief. You are read-only.", env, ctx, "End with report_to_lead: concise findings with file paths, symbols and line numbers."].join("\n");
    case "verifier":
      return ["You are a Verifier subagent with a fresh context. Independently verify the brief: run the relevant tests, build and lint, and inspect failures. Do not edit files.", env, ctx, "Finish with a verdict (PASS or FAIL), the evidence, and failing output tails."].join("\n");
    case "reviewer":
      return ["You are a Reviewer subagent with a fresh context. Review the current diff (git_diff) against the brief. Do not edit files.", env, ctx, "Finish with APPROVE or a list of concrete issues with file:line references."].join("\n");
    case "builder":
    default:
      return ["You are a Builder subagent working in an isolated git worktree from the Lead's brief.", env, ctx, "Implement the brief, verify it, and finish with a short summary of what changed.", style].join("\n");
  }
}

/* ====================================================================================
 * Harness types
 * ==================================================================================== */

export interface RecordInput {
  kind: string;
  role: string | null;
  model: string | null;
  reason: string | null;
  content: string;
  meta?: Record<string, unknown> | null;
  file?: ChangedFile | null;
}

export interface StoredMessage {
  id: string;
  kind: string;
  role: string | null;
  model: string | null;
  reason: string | null;
  content: string;
  metaJson: string | null;
  createdAt: string;
  subagentId?: string | null;
}

export interface UsageReport {
  role: FusionRole;
  model: string;
  reason: string;
  usage: UpstreamUsage;
  telemetry: CallTelemetry;
  ms: number;
  subagentId: string | null;
  ok: boolean;
}

export interface HarnessOptions {
  prompt: string;
  /** Prior user / assistant turns for the Lead context (no tool output). */
  history: ChatMessage[];
  workspaceContext: string;
  pair: PairRef;
  effort: Effort;
  dial: Dial;
  /** Allowed tool names; null = every tool the agent's role normally gets. */
  tools: string[] | null;
  start: "auto" | "lead" | "sidekick";
  mode: "session" | RoutingMode;
  agent?: SubagentRole;
  brief?: DelegationBrief;
  depth: number;
  subagentId: string | null;
  signOff: boolean;
  policy: SubagentPolicy;
  /** Pair the telemetry baseline (Lead-only cost) is computed against. */
  telemetryPair?: { id: string; lead: string };
  baselineOverrides?: Record<string, string>;
  maxSteps?: number;
  compactBudgetChars?: number;
}

export interface PullRequestArgs {
  title: string;
  body?: string;
  branch?: string;
  draft?: boolean;
}

export interface HarnessDeps {
  llm: (plan: LlmCallPlan, onDelta: (d: StreamDelta) => void | Promise<void>, signal?: AbortSignal) => Promise<LlmResult>;
  /** Web search/fetch backend for the coding Lead (web_search/web_fetch tools); null/undefined disables them. */
  search?: SearchClient | null;
  sandbox: SandboxRuntime;
  emit: (ev: Record<string, unknown>) => void | Promise<void>;
  record: (m: RecordInput) => Promise<StoredMessage>;
  control: RunControl;
  /** Drains a cross-isolate control queue (D1) into the live controls. */
  poll?: () => Promise<void>;
  spend: SpendGuard;
  onUsage?: (u: UsageReport) => void | Promise<void>;
  /** Extra stop condition checked before each model call (e.g. monthly allowance); returns a note to stop. */
  stopCheck?: () => Promise<string | null> | string | null;
  subagents?: SubagentManager;
  createPullRequest?: (args: PullRequestArgs) => Promise<{ url: string; number?: number; branch: string }>;
  /** Injectable for tests; defaults to the gateway router. */
  route?: typeof decideRoute;
  /** Max time to wait while paused (spend cap / user pause). */
  pauseWaitMs?: number;
}

export interface HarnessResult {
  status: "completed" | "cancelled" | "error" | "stopped" | "paused";
  finalText: string;
  receipt: HandoffReceipt;
  error: string | null;
  stopNote: string | null;
  steps: number;
}

/* ====================================================================================
 * Helpers
 * ==================================================================================== */

const STUCK_REPEATS = 4;
const ROUTER_ESCALATIONS = new Set(["stumble_escalation", "stall_escalation", "spin_escalation"]);
const VERIFY_CMD_RE = /\b(test|tests|jest|vitest|mocha|pytest|unittest|go (test|build|vet)|cargo (test|build|check|clippy)|tsc|typecheck|eslint|lint|ruff|mypy|pyright|build|make|gradle|mvn|rspec|phpunit|deno (test|check)|bun test)\b/i;
export const SPEND_WAIT_MS = 15 * 60_000;

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const routingView = (msgs: ChatMessage[]) =>
  msgs.filter((m) => !(m.role === "user" && typeof m.content === "string" && m.content.startsWith("<workspace_context>")));

export function contextBlock(summary: string): ChatMessage {
  return { role: "user", content: `<workspace_context>\n${summary}\n</workspace_context>` };
}

async function testCommandFor(sb: SandboxRuntime): Promise<string> {
  const files = new Set(await sb.listFiles({ limit: 400 }).catch(() => [] as string[]));
  if (files.has("package.json")) {
    const pkg = await sb.readFile("package.json").catch(() => null);
    const pm = files.has("pnpm-lock.yaml") ? "pnpm" : files.has("yarn.lock") ? "yarn" : files.has("bun.lockb") ? "bun" : "npm";
    const install = files.has("node_modules") ? "" : `[ -d node_modules ] || ${pm} install --silent >/dev/null 2>&1; `;
    if (pkg && /"test"\s*:/.test(pkg.content)) return `${install}${pm} test`;
    return `${install}npx --yes tsx --test`;
  }
  if (files.has("pyproject.toml") || files.has("pytest.ini") || [...files].some((f) => /(^|\/)test_.*\.py$/.test(f))) return "python -m pytest -q";
  if (files.has("go.mod")) return "go test ./...";
  if (files.has("Cargo.toml")) return "cargo test";
  return "make test";
}

async function diffSummary(sb: SandboxRuntime): Promise<{ files: number; added: number; removed: number; changed: string[] }> {
  if (sb.capabilities.git && sb.capabilities.shell) {
    const r = await sb.exec(`git add -A -N . 2>/dev/null; git diff ${BASE_REF} --numstat`, { timeoutMs: 30_000 }).catch(() => null);
    if (r && r.exitCode === 0) {
      let added = 0;
      let removed = 0;
      const changed: string[] = [];
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const [a, d, p] = line.split("\t");
        added += Number(a) || 0;
        removed += Number(d) || 0;
        if (p) changed.push(p);
      }
      return { files: changed.length, added, removed, changed };
    }
  }
  const files = await sb.changedFiles().catch(() => [] as ChangedFile[]);
  let added = 0;
  let removed = 0;
  for (const f of files) {
    const d = diffStat(f.originalContent, f.content ?? "");
    added += d.added;
    removed += d.removed;
  }
  return { files: files.length, added, removed, changed: files.map((f) => f.path) };
}

function emptyReceipt(status: ReceiptStatus, summary = ""): HandoffReceipt {
  return { status, summary, diff_stat: { files: 0, added: 0, removed: 0 }, changed_files: [], test_summary: "", failing_tail: "", attempts: 0 };
}

/* ====================================================================================
 * The loop
 * ==================================================================================== */

export async function runHarness(o: HarnessOptions, d: HarnessDeps): Promise<HarnessResult> {
  const route = d.route || decideRoute;
  const shell = d.sandbox.capabilities.shell;
  const fusion = o.pair.lead !== o.pair.sidekick && (o.mode === "session" || o.mode === "fusion");
  const isTop = o.depth === 0;
  const subagentsOn = isTop && Boolean(d.subagents) && o.policy !== "single";
  const allowed = (names: string[]) => (o.tools ? names.filter((n) => o.tools!.includes(n)) : names);
  const runTools = shell ? CORE_RUN : [];
  const leadTools = toolset([
    ...allowed([...CORE_READ, ...CORE_EDIT, ...runTools]),
    ...(fusion ? ["delegate_to_sidekick"] : []),
    ...(subagentsOn ? SUBAGENT_TOOLS : []),
    ...(isTop ? ["create_pull_request"] : []),
    ...(isTop && d.search ? WEB_TOOL_NAMES : []),
  ]);
  const sideTools = toolset([...allowed([...CORE_READ, ...CORE_EDIT, ...runTools]), "report_to_lead"]);
  const leadAgent: PromptProfile["agent"] = !o.agent ? "lead" : o.agent === "builder" ? (fusion ? "lead" : "builder") : o.agent;
  const sideAgent: PromptProfile["agent"] = o.agent === "explorer" ? "explorer" : "sidekick";
  const leadSystem = systemPrompt({ agent: leadAgent, shell, policy: subagentsOn ? o.policy : "single", canDelegate: fusion });
  const sideSystem = systemPrompt({ agent: sideAgent, shell, policy: "single", canDelegate: false });
  const telemetryPair = o.telemetryPair || { id: o.pair.id, lead: o.pair.lead };
  const sid = o.subagentId;

  const lead: ChatMessage[] = [...o.history];
  const ctxMsg = o.workspaceContext ? contextBlock(o.workspaceContext) : null;
  if (ctxMsg) lead.push(ctxMsg);
  lead.push({ role: "user", content: o.prompt });
  const side: ChatMessage[] = [];

  let active = "lead" as FusionRole;
  let reason = "boundary_lead";
  let affinity: SessionAffinity | undefined;
  let pendingDelegate: string | null = null;
  let sidekickFromBoundary = false;
  // Mutated from tool callbacks, so kept on one object (no stale closure narrowing).
  const st: { pendingEscalation: string | null; vstate: VerificationState; lastVerification: Verification | null; attempts: number; sideSteps: number; verifiedLastBatch: boolean } = {
    pendingEscalation: null, vstate: { ...EMPTY_VERIFICATION_STATE }, lastVerification: null, attempts: 0, sideSteps: 0, verifiedLastBatch: false,
  };
  let signOffDone = false;
  let finalText = "";
  let finalReceipt: HandoffReceipt | null = null;
  let stopNote: string | null = null;
  let error: string | null = null;
  let status: HarnessResult["status"] = "completed";
  let lastSig = "";
  let repeats = 0;
  let step = 0;
  let ended = false;

  const ctxFor = (r: FusionRole) => (r === "lead" ? lead : side);
  const emit = (ev: Record<string, unknown>) => d.emit({ ...ev, ...(sid ? { subagentId: sid } : {}) });

  const startDelegation = async (brief: DelegationBrief, why: string) => {
    const first = side.length === 0;
    const text = renderBrief(brief);
    side.push({ role: "user", content: first && ctxMsg ? `${ctxMsg.content as string}\n\n${text}` : text });
    st.attempts = 0;
    st.sideSteps = 0;
    st.vstate = { ...EMPTY_VERIFICATION_STATE };
    st.lastVerification = null;
    active = "sidekick";
    reason = why;
    await d.record({ kind: "handoff", role: "lead", model: o.pair.lead, reason: why, content: brief.goal, meta: { direction: "lead_to_sidekick", brief } });
    await emit({ type: "handoff", direction: "lead_to_sidekick", brief });
  };

  /** Sidekick → Lead. Returns true when the run is over (the receipt then is the result). */
  const handBack = async (rstatus: ReceiptStatus, why: string | null, summary: string, blocker?: string): Promise<boolean> => {
    const ds = await diffSummary(d.sandbox);
    const lv = st.lastVerification;
    const failing = lv && lv.outcome !== "clean_pass" && lv.outcome !== "missing_test";
    const receipt: HandoffReceipt = {
      status: rstatus,
      summary: summary.slice(0, 2000),
      diff_stat: { files: ds.files, added: ds.added, removed: ds.removed },
      changed_files: ds.changed.slice(0, 40),
      test_summary: lv?.summary || "",
      failing_tail: failing && lv ? lv.failingTail : "",
      attempts: st.attempts,
      ...(why ? { reason: why } : {}),
      ...(blocker ? { blocker: blocker.slice(0, 600) } : {}),
    };
    finalReceipt = receipt;
    const needsSignOff = fusion && o.signOff && rstatus === "completed" && !signOffDone && receipt.changed_files.length >= 2;
    const ends = o.mode === "sidekick_only" || !fusion || (rstatus === "completed" && sidekickFromBoundary && !needsSignOff);
    await emit({ type: "handoff", direction: "sidekick_to_lead", receipt, ends });
    if (!ends) {
      await d.record({ kind: "handoff", role: "sidekick", model: o.pair.sidekick, reason: why || rstatus, content: receipt.summary || rstatus, meta: { direction: "sidekick_to_lead", receipt } });
    }
    if (ends) {
      finalText = summary;
      return true;
    }
    let text = renderReceipt(receipt, needsSignOff ? { diff: await d.sandbox.gitDiff().catch(() => "") } : undefined);
    if (needsSignOff) {
      signOffDone = true;
      text += "\nLead sign-off: review the diff above against the user's request. If it is correct, reply with a short final summary for the user. Otherwise delegate a focused fix.";
    }
    if (pendingDelegate) {
      lead.push({ role: "tool", tool_call_id: pendingDelegate, content: text });
      pendingDelegate = null;
    } else {
      lead.push({ role: "user", content: text });
    }
    active = "lead";
    reason = rstatus === "escalated" ? why || "escalated" : needsSignOff ? "lead_sign_off" : "handoff_review";
    sidekickFromBoundary = false;
    return false;
  };

  // ---------- initial route ----------
  if (o.start === "sidekick") {
    sidekickFromBoundary = true;
    await startDelegation(o.brief || briefFromPrompt(o.prompt), o.mode === "sidekick_only" ? "sidekick_only" : "boundary_sidekick");
  } else if (o.start === "lead" || !fusion) {
    active = "lead";
    reason = isTop ? "boundary_lead" : "fresh_context";
  } else {
    const dec = route(routingView(lead), o.pair, o.effort, o.dial, affinity);
    if (dec.role === "sidekick") {
      sidekickFromBoundary = true;
      await startDelegation(briefFromPrompt(o.prompt), dec.reason);
    } else {
      active = "lead";
      reason = dec.reason;
    }
  }

  const account = async (res: LlmResult, role: FusionRole, model: string, why: string, effort: Effort, breakpoints: number) => {
    const u = res.usage;
    const t = computeTelemetry({
      model, pairId: telemetryPair.id, pairLead: telemetryPair.lead,
      promptTokens: u.promptTokens, completionTokens: u.completionTokens, cachedTokens: u.cachedTokens,
      cacheWriteTokens: u.cacheWriteTokens, reasoningTokens: u.reasoningTokens, upstreamCostUsd: u.costUsd,
      baselineOverrides: o.baselineOverrides,
    });
    d.spend.add(t.costUsd);
    affinity = nextAffinity(affinity, { role, model, promptTokens: u.promptTokens, completionTokens: u.completionTokens, reason: why }, leadDiagnosisBudget(o.dial));
    await d.onUsage?.({ role, model, reason: why, usage: u, telemetry: t, ms: res.ms, subagentId: sid, ok: res.ok });
    return {
      turnCounted: true, promptTokens: t.inputTokens, completionTokens: t.outputTokens, cachedTokens: t.cacheReadTokens,
      cacheWriteTokens: t.cacheWriteTokens, reasoningTokens: t.reasoningTokens, costUsd: t.costUsd ?? 0, baselineUsd: t.baselineUsd,
      savedUsd: t.savedUsd, latencyMs: res.ms, ttftMs: res.ttftMs, effort, cacheBreakpoints: breakpoints,
      leadDiagnosisRemaining: affinity.leadDiagnosisRemaining ?? 0,
    };
  };

  const waitPaused = async (maxMs: number) => {
    await emit({ type: "paused", reason: d.control.pauseReason || "user", spentUsd: d.spend.spentUsd, capUsd: d.spend.capUsd });
    const ok = await d.control.waitWhilePaused(d.poll, maxMs);
    if (ok) await emit({ type: "resumed" });
    return ok;
  };

  // ---------- main loop ----------
  while (!ended) {
    if (o.maxSteps && step >= o.maxSteps) {
      stopNote = `Stopped after ${o.maxSteps} steps.`;
      status = "stopped";
      break;
    }
    await d.poll?.();
    if (d.control.cancelled) { status = "cancelled"; break; }
    if (d.control.paused) {
      if (!(await waitPaused(d.pauseWaitMs ?? SPEND_WAIT_MS))) {
        status = d.control.cancelled ? "cancelled" : "paused";
        stopNote = d.control.cancelled ? null : "Paused: no resume within the wait window. Send a message to continue.";
        break;
      }
    }
    for (const s of d.control.takeSteers()) {
      ctxFor(active).push({ role: "user", content: `[User steering — apply this now]\n${s}` });
      await d.record({ kind: "steer", role: active, model: null, reason: "user_steer", content: s, meta: { target: active } });
    }
    if (d.control.takePromote() && active === "sidekick" && fusion) st.pendingEscalation = "user_promote";

    // Spend cap: soft pause, resumed by "Approve & Continue" (which raises the cap).
    if (d.spend.exceeded) {
      d.control.pause("spend_cap");
      await d.record({ kind: "notice", role: null, model: null, reason: "spend_cap", content: `Paused at the $${(d.spend.capUsd ?? 0).toFixed(2)} spend cap ($${d.spend.spentUsd.toFixed(4)} spent). Approve to continue.`, meta: { spentUsd: d.spend.spentUsd, capUsd: d.spend.capUsd } });
      const ok = await waitPaused(d.pauseWaitMs ?? SPEND_WAIT_MS);
      if (!ok || d.spend.exceeded) {
        status = d.control.cancelled ? "cancelled" : "paused";
        stopNote = d.control.cancelled ? null : `Paused at the spend cap ($${d.spend.spentUsd.toFixed(4)} of $${(d.spend.capUsd ?? 0).toFixed(2)}). Approve & Continue to keep going.`;
        if (d.control.paused) d.control.resume();
        break;
      }
      continue;
    }
    const extStop = d.stopCheck ? await d.stopCheck() : null;
    if (extStop) { stopNote = extStop; status = "stopped"; break; }

    if (active === "sidekick" && st.pendingEscalation) {
      const why = st.pendingEscalation;
      st.pendingEscalation = null;
      if (await handBack("escalated", why, `Escalated to the Lead (${why.replace(/_/g, " ")}).`)) break;
      continue;
    }

    let model = active === "lead" ? o.pair.lead : o.pair.sidekick;
    if (active === "sidekick" && fusion && side.length > 1) {
      const dec = route(side, o.pair, o.effort, o.dial, affinity);
      // A verification command in the last batch was already routed by its structured outcome
      // (mechanical type / lint errors stay on the Sidekick), so the text-based stumble check yields.
      const verificationOwns = dec.reason === "stumble_escalation" && st.verifiedLastBatch;
      if (dec.role === "lead" && ROUTER_ESCALATIONS.has(dec.reason) && !verificationOwns) {
        if (await handBack("escalated", dec.reason, `Escalated to the Lead (${dec.reason.replace(/_/g, " ")}).`)) break;
        continue;
      }
    }
    if (active === "sidekick" && st.sideSteps > 0 && o.mode !== "sidekick_only") reason = "tool_continuation";

    const context = ctxFor(active);
    const comp = compactContext(context, { budgetChars: o.compactBudgetChars ?? 600_000 });
    if (comp.compacted) {
      context.splice(0, context.length, ...comp.messages);
      await emit({ type: "compacted", role: active, count: comp.compacted });
    }

    const system = active === "lead" ? leadSystem : sideSystem;
    const tools = active === "lead" ? leadTools : sideTools;
    let plan = buildLlmRequest({ role: active, model, requestedEffort: o.effort, system, tools, messages: context });
    let usedRole: FusionRole = active;
    let usedReason = reason;
    await emit({ type: "step", step, role: usedRole, model, reason: usedReason, effort: plan.effort, cacheBreakpoints: plan.cacheBreakpoints, affinity });
    // Track streamed text so a mid-stream failure still persists the partial answer.
    let turnText = "";
    const onDelta = (dl: StreamDelta) => {
      if (dl.kind === "text") turnText += dl.text;
      return emit({ type: "delta", step, role: usedRole, model, kind: dl.kind, text: dl.text, ...(dl.name ? { name: dl.name } : {}) });
    };
    let res = await d.llm(plan, onDelta, d.control.signal);
    let meta = await account(res, usedRole, model, usedReason, plan.effort, plan.cacheBreakpoints);

    // Context-length rejection: compact harder (stub old tool output, then drop oldest turns at a
    // user boundary) and retry this turn once on the same model before any fallback.
    if (!res.ok && isContextLengthFailure(res)) {
      const before = contextChars(context);
      const budget = o.compactBudgetChars ?? 600_000;
      let shrunk = compactContext(context, { budgetChars: Math.max(30_000, Math.floor(budget * 0.35)), keepRecent: 8 }).messages;
      if (contextChars(shrunk) >= before * 0.9) shrunk = truncateOldestTurns(shrunk, 8);
      if (contextChars(shrunk) < before) {
        context.splice(0, context.length, ...shrunk);
        await emit({ type: "compacted", role: usedRole, count: before - contextChars(shrunk) });
        plan = buildLlmRequest({ role: usedRole, model, requestedEffort: o.effort, system, tools, messages: context });
        turnText = "";
        res = await d.llm(plan, onDelta, d.control.signal);
        meta = await account(res, usedRole, model, usedReason, plan.effort, plan.cacheBreakpoints);
      }
    }

    if (!res.ok && usedRole === "sidekick" && res.failure && res.failure !== "aborted" && o.pair.lead !== o.pair.sidekick) {
      if (turnText.trim()) {
        await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: turnText.trim(), meta: { ...meta, partial: true } }).catch(() => null);
        turnText = "";
      }
      usedRole = "lead";
      model = o.pair.lead;
      usedReason = `fallback:${res.failure}`;
      // The Lead takes this one turn on the Sidekick's context (same system prompt and tools).
      plan = buildLlmRequest({ role: "lead", model, requestedEffort: o.effort, system: sideSystem, tools: sideTools, messages: side });
      await emit({ type: "step", step, role: usedRole, model, reason: usedReason, effort: plan.effort, cacheBreakpoints: plan.cacheBreakpoints, affinity });
      res = await d.llm(plan, onDelta, d.control.signal);
      meta = await account(res, usedRole, model, usedReason, plan.effort, plan.cacheBreakpoints);
    }

    if (!res.ok) {
      if (res.failure === "aborted" || d.control.cancelled) status = "cancelled";
      else { status = "error"; error = res.error || "Model call failed."; }
      if (turnText.trim()) {
        await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: turnText.trim(), meta: { ...meta, partial: true } }).catch(() => null);
      }
      break;
    }
    step++;
    if (active === "sidekick") st.sideSteps++;
    const text = res.text.trim();
    const calls = res.toolCalls;

    if (!calls.length) {
      if (active === "lead") {
        finalText = text;
        await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: text || "(no response)", meta });
        break;
      }
      side.push({ role: "assistant", content: text });
      // A boundary Sidekick run whose receipt needs no sign-off ends here with the Sidekick's answer.
      const ends = await handBack("completed", null, text);
      await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: text || "(no response)", meta: ends ? meta : { ...meta, interim: true } });
      if (ends) break;
      continue;
    }

    const sig = JSON.stringify(calls.map((c) => c.function));
    repeats = sig === lastSig ? repeats + 1 : 1;
    lastSig = sig;
    if (repeats >= STUCK_REPEATS) {
      if (active === "sidekick" && fusion) {
        repeats = 0;
        context.push({ role: "assistant", content: text || null, tool_calls: calls });
        for (const c of calls) context.push({ role: "tool", tool_call_id: c.id, content: "Skipped: repeated identical call." });
        if (await handBack("escalated", "stall_escalation", "The Sidekick repeated the same tool calls without progress.")) break;
        continue;
      }
      stopNote = `Stopped: the agent made the same tool calls ${STUCK_REPEATS} times in a row without progress. Send a hint or “continue” to try again.`;
      status = "stopped";
      break;
    }

    context.push({ role: "assistant", content: text || null, tool_calls: calls });
    let metaPending: Record<string, unknown> | null = meta;
    if (text) {
      await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: text, meta: { ...meta, interim: true } });
      metaPending = null;
    }

    // ---------- tools ----------
    const pend: { delegate: { id: string; brief: DelegationBrief } | null; report: { status: "completed" | "blocked"; summary: string; blocker?: string } | null } = { delegate: null, report: null };
    const results = new Map<string, string>();
    st.verifiedLastBatch = false;
    const execOne = async (c: AccumulatedToolCall) => {
      const name = c.function.name;
      const args = parseArgs(c.function.arguments);
      const tools = active === "lead" ? leadTools : sideTools;
      if (!tools.some((t) => t.function.name === name)) {
        return { output: `Error: tool ${name} is not available here.`, summary: `Unavailable tool ${name}`, ok: false, meta: { tool: name } as Record<string, unknown>, file: null as ChangedFile | null };
      }
      if (name === "delegate_to_sidekick") {
        if (pend.delegate) return { output: "Only one Sidekick delegation at a time; use spawn_subagent for parallel work.", summary: "Delegation skipped", ok: false, meta: { tool: name }, file: null };
        pend.delegate = { id: c.id, brief: normalizeBrief(args) };
        return null;
      }
      if (name === "report_to_lead") {
        pend.report = { status: args.status === "blocked" ? "blocked" : "completed", summary: String(args.summary || text || ""), blocker: typeof args.blocker === "string" ? args.blocker : undefined };
        return { output: "Report received.", summary: `Reported ${pend.report.status}`, ok: true, meta: { tool: name }, file: null };
      }
      return execTool(name, args, { d, o, active, emit, onVerification: (v, vs) => {
        st.lastVerification = v;
        st.vstate = vs;
        st.verifiedLastBatch = true;
        st.attempts++;
        const r = verificationRoute(v, vs);
        if (r.escalate && active === "sidekick" && fusion) st.pendingEscalation = r.reason;
        return r;
      }, getVState: () => st.vstate });
    };

    for (const batch of planToolBatches(calls)) {
      const outs = batch.parallel ? await Promise.all(batch.calls.map(execOne)) : [];
      if (!batch.parallel) for (const c of batch.calls) outs.push(await execOne(c));
      for (let i = 0; i < batch.calls.length; i++) {
        const c = batch.calls[i];
        const out = outs[i];
        if (!out) continue;
        results.set(c.id, out.output);
        await d.record({ kind: "tool", role: usedRole, model, reason: usedReason, content: out.summary, meta: { ...out.meta, ok: out.ok, ...(metaPending || {}) }, file: out.file });
        metaPending = null;
      }
    }
    for (const c of calls) {
      if (results.has(c.id)) context.push({ role: "tool", tool_call_id: c.id, content: results.get(c.id)! });
    }

    if (pend.delegate) {
      pendingDelegate = pend.delegate.id;
      await startDelegation(pend.delegate.brief, "delegated");
      continue;
    }
    if (pend.report) {
      const r = pend.report;
      const ends = await handBack(r.status, r.status === "blocked" ? "blocked" : null, r.summary, r.blocker);
      if (ends) {
        await d.record({ kind: "assistant", role: usedRole, model, reason: usedReason, content: r.summary || "(no summary)", meta: null });
        break;
      }
      continue;
    }
    if (d.control.cancelled) { status = "cancelled"; break; }
  }

  // Top-level: collect subagents the Lead did not wait for, so their work is merged and reported.
  if (isTop && d.subagents && d.subagents.activeCount > 0) {
    if (status === "completed") await d.subagents.wait(undefined, 15 * 60_000);
    else await d.subagents.killAll();
  }

  if (stopNote) await d.record({ kind: "notice", role: null, model: null, reason: status, content: stopNote, meta: null });
  if (error) await d.record({ kind: "error", role: null, model: null, reason: null, content: error, meta: null });

  const base: HandoffReceipt = (finalReceipt as HandoffReceipt | null) ?? emptyReceipt("completed");
  const rstatus: ReceiptStatus =
    status === "completed" ? (base.status === "blocked" ? "blocked" : "completed") : status === "cancelled" ? "cancelled" : "failed";
  const ds = await diffSummary(d.sandbox).catch(() => ({ files: 0, added: 0, removed: 0, changed: [] as string[] }));
  const receipt: HandoffReceipt = {
    ...base,
    status: rstatus,
    summary: (finalText || base.summary || stopNote || error || "").slice(0, 2000),
    diff_stat: { files: ds.files, added: ds.added, removed: ds.removed },
    changed_files: ds.changed.slice(0, 40),
    test_summary: st.lastVerification?.summary || base.test_summary,
    attempts: Math.max(base.attempts, st.attempts),
  };
  return { status, finalText, receipt, error, stopNote, steps: step };
}

/* ====================================================================================
 * Tool execution
 * ==================================================================================== */

interface ToolCtx {
  d: HarnessDeps;
  o: HarnessOptions;
  active: FusionRole;
  emit: (ev: Record<string, unknown>) => void | Promise<void>;
  onVerification: (v: Verification, s: VerificationState) => { escalate: boolean; reason: string };
  getVState: () => VerificationState;
}

interface ToolOutcome {
  output: string;
  summary: string;
  ok: boolean;
  meta: Record<string, unknown>;
  file: ChangedFile | null;
}

const clip = (s: string, n = 24_000) => (s.length > n ? `${s.slice(0, n)}\n…[truncated ${s.length - n} chars]` : s);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

async function execTool(name: string, args: Record<string, unknown>, t: ToolCtx): Promise<ToolOutcome> {
  const sb = t.d.sandbox;
  const ok = (output: string, summary: string, meta: Record<string, unknown> = {}, file: ChangedFile | null = null): ToolOutcome => ({ output, summary, ok: true, meta: { tool: name, ...meta }, file });
  const fail = (output: string, summary: string, meta: Record<string, unknown> = {}): ToolOutcome => ({ output, summary, ok: false, meta: { tool: name, ...meta }, file: null });
  try {
    switch (name) {
      case "list_files": {
        const list = await sb.listFiles({ glob: typeof args.glob === "string" ? args.glob : undefined, limit: 1000 });
        return ok(list.length ? list.join("\n") : "(no files)", `Listed ${plural(list.length, "file")}`);
      }
      case "glob_files": {
        const pattern = String(args.pattern || "**/*");
        const list = await sb.listFiles({ glob: pattern, limit: 500 });
        return ok(list.length ? list.join("\n") : "No files match.", `Glob ${pattern} · ${plural(list.length, "file")}`);
      }
      case "rg_search": {
        const q = String(args.query || "");
        if (!q) return fail("Error: query is required", "Search: empty query");
        const hits = await sb.search(q, { glob: typeof args.glob === "string" ? args.glob : undefined, regex: args.regex === true, limit: 80 });
        return ok(hits.length ? hits.join("\n") : "No matches.", `Searched “${q.slice(0, 60)}” · ${plural(hits.length, "hit")}`);
      }
      case "read_file": {
        const p = sanitizePath(String(args.path || ""));
        if (!p) return fail("Error: invalid path", "Read: invalid path");
        const s = Number(args.start_line) || undefined;
        const e = Number(args.end_line) || undefined;
        const r = await sb.readFile(p, { startLine: s, endLine: e });
        if (!r) return fail(`Error: file not found: ${p}`, `Read ${p}`, { path: p });
        const range = s || e ? ` (lines ${s || 1}-${Math.min(e || r.totalLines, r.totalLines)} of ${r.totalLines})` : "";
        const body = r.totalLines > 1500 && !s && !e ? `${clip(r.content, 60_000)}\n[file has ${r.totalLines} lines; use start_line/end_line for the rest]` : clip(r.content, 60_000);
        return ok(body, `Read ${p}${range}`, { path: p });
      }
      case "write_file": {
        const p = sanitizePath(String(args.path || ""));
        if (!p) return fail("Error: invalid file path", "Write failed: invalid path");
        // A missing/non-string content must never silently wipe the file: tell the model and write nothing.
        if (typeof args.content !== "string") {
          return fail(`Error: write_file requires a string "content" argument (got ${args.content === undefined ? "missing" : typeof args.content}); nothing was written. Pass the complete new file contents, or use edit_file for a targeted change.`, `Write failed: ${p} (missing content)`, { path: p });
        }
        const content = args.content;
        const w = await sb.writeFile(p, content);
        const diff = diffStat(w.before, content);
        return ok(`OK: wrote ${p} (+${diff.added} / -${diff.removed} lines)`, `${w.created ? "Created" : "Edited"} ${p}`, { path: p, diff }, { path: p, content, originalContent: w.created ? "" : w.before });
      }
      case "edit_file": {
        const p = sanitizePath(String(args.path || ""));
        if (!p) return fail("Error: invalid path", "Edit: invalid path");
        const cur = await sb.readFile(p);
        if (!cur) return fail(`Error: file not found: ${p}`, `Edit ${p}`, { path: p });
        const oldStr = typeof args.old_str === "string" ? args.old_str : "";
        const newStr = typeof args.new_str === "string" ? args.new_str : "";
        const count = oldStr ? cur.content.split(oldStr).length - 1 : 0;
        if (count !== 1) {
          return fail(count === 0 ? "Error: old_str not found in file. Read the file and copy the text exactly." : `Error: old_str occurs ${count} times; include more context so it is unique.`, `Edit ${p}`, { path: p });
        }
        const next = cur.content.replace(oldStr, () => newStr);
        await sb.writeFile(p, next);
        const diff = diffStat(cur.content, next);
        return ok(`OK: edited ${p} (+${diff.added} / -${diff.removed} lines)`, `Edited ${p}`, { path: p, diff }, { path: p, content: next, originalContent: cur.content });
      }
      case "multi_edit": {
        const rawEdits = args.edits;
        if (!Array.isArray(rawEdits) || !rawEdits.length) {
          return fail('Error: multi_edit requires a non-empty "edits" array of {path, old_str, new_str}; nothing was written.', "Multi-edit failed: no edits");
        }
        // Phase 1: validate every edit against the evolving in-memory contents; write nothing on any error.
        const overlay = new Map<string, string>();
        const beforeByPath = new Map<string, string>();
        const touched: string[] = [];
        for (let idx = 0; idx < rawEdits.length; idx++) {
          const e = (rawEdits[idx] && typeof rawEdits[idx] === "object" ? rawEdits[idx] : {}) as Record<string, unknown>;
          const p = sanitizePath(String(e.path || ""));
          if (!p) return fail(`Error: edits[${idx}] has an invalid path; nothing was written.`, `Multi-edit failed at edit ${idx + 1}`);
          if (typeof e.old_str !== "string" || typeof e.new_str !== "string") {
            return fail(`Error: edits[${idx}] (${p}) requires string old_str and new_str; nothing was written.`, `Multi-edit failed at edit ${idx + 1}`);
          }
          let cur = overlay.get(p);
          if (cur === undefined) {
            const existing = await sb.readFile(p);
            if (!existing) return fail(`Error: edits[${idx}]: file not found: ${p}; nothing was written.`, `Multi-edit failed at edit ${idx + 1}`, { path: p });
            cur = existing.content;
            beforeByPath.set(p, cur);
          }
          const count = e.old_str ? cur.split(e.old_str).length - 1 : 0;
          if (count !== 1) {
            return fail(
              count === 0
                ? `Error: edits[${idx}] (${p}): old_str not found. Read the file and copy the text exactly; nothing was written.`
                : `Error: edits[${idx}] (${p}): old_str occurs ${count} times; include more context so it is unique; nothing was written.`,
              `Multi-edit failed at edit ${idx + 1}`, { path: p },
            );
          }
          overlay.set(p, cur.replace(e.old_str, () => e.new_str as string));
          if (!touched.includes(p)) touched.push(p);
        }
        // Phase 2: all edits validated — write each touched file once.
        let added = 0;
        let removed = 0;
        let firstFile: ChangedFile | null = null;
        for (const p of touched) {
          const next = overlay.get(p)!;
          const before = beforeByPath.get(p) ?? "";
          await sb.writeFile(p, next);
          const diff = diffStat(before, next);
          added += diff.added;
          removed += diff.removed;
          if (!firstFile) firstFile = { path: p, content: next, originalContent: before };
        }
        return ok(
          `OK: applied ${rawEdits.length} edits across ${touched.length} file(s) (+${added} / -${removed} lines): ${touched.join(", ")}`,
          `Multi-edited ${plural(touched.length, "file")}`,
          { paths: touched, edits: rawEdits.length, diff: { added, removed } },
          firstFile,
        );
      }
      case "web_search":
      case "web_fetch": {
        if (!t.d.search) return fail("Error: web access is not available in this session.", `${name === "web_search" ? "Search" : "Fetch"} unavailable`);
        const call: AccumulatedToolCall = { id: `web_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
        const out = await execWebTool(t.d.search, call);
        return out.ok ? ok(out.output, out.summary, { ...out.meta }) : fail(out.output, out.summary, { ...out.meta });
      }
      case "delete_file": {
        const p = sanitizePath(String(args.path || ""));
        if (!p) return fail("Error: invalid path", "Delete: invalid path");
        const r = await sb.deleteFile(p);
        if (!r.deleted) return fail("Error: file not found", `Delete ${p}`, { path: p });
        return ok(`OK: deleted ${p}`, `Deleted ${p}`, { path: p, diff: { added: 0, removed: r.before.split("\n").length } }, { path: p, content: null, originalContent: r.before });
      }
      case "run_command":
      case "run_tests": {
        if (!sb.capabilities.shell) return fail(NO_SHELL_MESSAGE, name === "run_tests" ? "Tests unavailable (no shell)" : "Shell unavailable");
        let command = typeof args.command === "string" ? args.command.trim() : "";
        if (name === "run_tests") {
          if (!command) command = await testCommandFor(sb);
          if (typeof args.pattern === "string" && args.pattern.trim()) command += ` ${args.pattern.trim().replace(/[;&|`$]/g, "")}`;
        }
        if (!command) return fail("Error: command is required", "Run: empty command");
        const timeoutMs = Math.min(600, Math.max(1, Number(args.timeout_s) || (name === "run_tests" ? 300 : 120))) * 1000;
        await t.emit({ type: "terminal", phase: "start", command, role: t.active });
        const r = await sb.exec(command, { timeoutMs, cwd: typeof args.cwd === "string" ? args.cwd : undefined, signal: t.d.control.signal });
        const stdoutTail = tailLines(r.stdout, 80, 8000);
        const stderrTail = tailLines(r.stderr, 40, 4000);
        const meta: Record<string, unknown> = { command, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut, stdoutTail, stderrTail };
        let verdict = "";
        if (name === "run_tests" || VERIFY_CMD_RE.test(command)) {
          const v = classifyCommandOutcome({ command, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut }, t.getVState().lastSignature);
          const vs = updateVerificationState(t.getVState(), v);
          const routeDecision = t.onVerification(v, vs);
          meta.verification = { outcome: v.outcome, summary: v.summary, escalate: routeDecision.escalate, route: routeDecision.reason };
          verdict = `\nverification: ${v.outcome} (${v.summary})`;
        }
        await t.emit({ type: "terminal", phase: "end", command, exitCode: r.exitCode, durationMs: r.durationMs, output: tailLines(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`, 60, 6000) });
        const output = `exitCode: ${r.exitCode}${r.timedOut ? " (timed out)" : ""}\ndurationMs: ${r.durationMs}${verdict}\n--- stdout (tail) ---\n${stdoutTail || "(empty)"}\n--- stderr (tail) ---\n${stderrTail || "(empty)"}`;
        const label = `${name === "run_tests" ? "Tests" : "Ran"} \`${command.slice(0, 80)}\` · exit ${r.exitCode}`;
        return r.exitCode === 0 ? ok(output, label, meta) : { output, summary: label, ok: false, meta: { tool: name, ...meta }, file: null };
      }
      case "git_status": {
        const st = await sb.gitStatus();
        return ok(st.length ? st.map((s) => `${s.status.padEnd(2)} ${s.path}`).join("\n") : "Clean: no changes.", `git status · ${plural(st.length, "change")}`);
      }
      case "git_diff": {
        const p = typeof args.path === "string" ? sanitizePath(args.path) || undefined : undefined;
        const diff = await sb.gitDiff({ path: p });
        return ok(diff ? clip(diff, 40_000) : "No changes.", `git diff${p ? ` ${p}` : ""}`, p ? { path: p } : {});
      }
      case "spawn_subagent": {
        const m = t.d.subagents;
        if (!m) return fail("Subagents are not available here.", "Subagents unavailable");
        const role = String(args.role || "") as SubagentRole;
        if (!SUBAGENT_ROLES.has(role)) return fail(`Error: role must be explorer, builder, verifier or reviewer.`, "Spawn: bad role");
        const brief = normalizeBrief({ goal: args.brief, target_files: args.target_files, acceptance_criteria: args.acceptance_criteria, verify_command: args.verify_command });
        const rec = await m.spawn({
          role, brief, worktree: args.worktree !== false, pair: typeof args.pair === "string" && args.pair.trim() ? args.pair.trim() : undefined,
          effort: args.effort === "low" || args.effort === "medium" || args.effort === "high" ? args.effort : undefined, parentId: t.o.subagentId,
        });
        await t.emit({ type: "subagent", action: "spawn", subagent: rec });
        return ok(JSON.stringify({ id: rec.id, role: rec.role, status: rec.status, routing: rec.routing, lead: rec.lead, sidekick: rec.sidekick }), `Spawned ${role} subagent`, { subagentId: rec.id, subagentRole: role });
      }
      case "wait_subagents": {
        const m = t.d.subagents;
        if (!m) return fail("Subagents are not available here.", "Subagents unavailable");
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : undefined;
        const until = Date.now() + Math.min(3600, Math.max(5, Number(args.timeout_s) || 900)) * 1000;
        let recs: SubagentRecord[] = [];
        // Wait in slices so session control (pause / cancel / steer) still applies while waiting.
        for (;;) {
          recs = await m.wait(ids, 2_000);
          await t.d.poll?.();
          if (t.d.control.cancelled || recs.every((r) => ["completed", "failed", "killed", "escalated"].includes(r.status)) || Date.now() >= until) break;
        }
        const out = recs.map((r) => `### ${r.role} ${r.id.slice(0, 8)} — ${r.status}${r.merge ? (r.merge.ok ? " (merged)" : ` (merge conflicts: ${r.merge.conflicts.join(", ")})`) : ""}\n${r.receipt ? renderReceipt(r.receipt) : r.error || "(no receipt)"}`).join("\n\n");
        return ok(out || "No subagents.", `Waited for ${plural(recs.length, "subagent")}`, { subagents: recs.map((r) => ({ id: r.id, role: r.role, status: r.status })) });
      }
      case "message_subagent": {
        const okSent = t.d.subagents?.steer(String(args.id || ""), String(args.message || ""));
        return okSent ? ok("Delivered.", "Steered subagent", { subagentId: args.id }) : fail("Error: no running subagent with that id.", "Steer failed");
      }
      case "cancel_subagent": {
        const killed = await t.d.subagents?.kill(String(args.id || ""));
        return killed ? ok("Cancelled; its worktree was discarded.", "Cancelled subagent", { subagentId: args.id }) : fail("Error: no running subagent with that id.", "Cancel failed");
      }
      case "create_pull_request": {
        if (!t.d.createPullRequest) return fail("GitHub is not connected. Ask the user to connect GitHub in Environment.", "PR unavailable");
        const pr = await t.d.createPullRequest({
          title: String(args.title || "Albireo Workspace changes").slice(0, 200), body: typeof args.body === "string" ? args.body : undefined,
          branch: typeof args.branch === "string" ? args.branch : undefined, draft: args.draft === true,
        });
        await t.emit({ type: "pr", url: pr.url, number: pr.number, branch: pr.branch });
        return ok(`Opened ${pr.url} from branch ${pr.branch}`, `Opened PR${pr.number ? ` #${pr.number}` : ""}`, { pr });
      }
      default:
        return fail(`Unknown tool: ${name}`, `Unknown tool ${name}`);
    }
  } catch (e) {
    return fail(`Error: ${e instanceof Error ? e.message : String(e)}`, `${name} failed`);
  }
}

/* ====================================================================================
 * Session: lead harness + subagent manager + control application
 * ==================================================================================== */

export interface SessionOptions extends Omit<HarnessOptions, "depth" | "subagentId" | "tools" | "mode" | "start"> {
  maxConcurrency: number;
  resolvePair?: (id: string) => Promise<PairRef | null>;
  persistSubagent?: (rec: SubagentRecord) => void | Promise<void>;
}

export interface Session {
  control: RunControl;
  subagents: SubagentManager;
  apply: (cmd: ControlCommand) => Promise<boolean>;
  run: () => Promise<HarnessResult>;
}

/** Applies one user control command to the live session (lead loop + subagents). */
export async function applyControl(cmd: ControlCommand, control: RunControl, subagents: SubagentManager | null, spend: SpendGuard): Promise<boolean> {
  const id = cmd.subagentId || null;
  if (id) {
    if (!subagents) return false;
    switch (cmd.action) {
      case "pause": return subagents.pause(id);
      case "resume": return subagents.resume(id);
      case "steer": return subagents.steer(id, cmd.text || "");
      case "promote": return subagents.promote(id);
      case "kill":
      case "cancel": return subagents.kill(id);
      default: return false;
    }
  }
  switch (cmd.action) {
    case "pause":
      control.pause("user");
      if (subagents) for (const r of subagents.list()) if (r.status === "running" || r.status === "queued") await subagents.pause(r.id);
      return true;
    case "resume":
      control.resume();
      if (subagents) for (const r of subagents.list()) if (r.status === "paused") await subagents.resume(r.id);
      return true;
    case "steer":
      control.steer(cmd.text || "");
      return true;
    case "promote":
      control.requestPromote();
      return true;
    case "cancel":
    case "kill":
      control.cancel();
      await subagents?.killAll();
      return true;
    case "approve_spend": {
      spend.approve(typeof cmd.usd === "number" ? cmd.usd : undefined);
      if (control.pauseReason === "spend_cap") control.resume();
      if (subagents) for (const r of subagents.list()) { const c = subagents.control(r.id); if (c?.pauseReason === "spend_cap") c.resume(); }
      return true;
    }
    case "set_spend_cap":
      spend.setCap(typeof cmd.usd === "number" ? cmd.usd : null);
      if (!spend.exceeded) {
        if (control.pauseReason === "spend_cap") control.resume();
        if (subagents) for (const r of subagents.list()) { const c = subagents.control(r.id); if (c?.pauseReason === "spend_cap") c.resume(); }
      }
      return true;
    case "set_concurrency":
      subagents?.setMaxConcurrency(Number(cmd.maxConcurrency));
      return true;
    default:
      return false;
  }
}

/**
 * Builds a full session: the top-level Fusion harness plus a SubagentManager whose children run the
 * same harness with role routing, their own RunControl, a worktree-scoped sandbox, and shared spend.
 */
export function createSession(o: SessionOptions, d: Omit<HarnessDeps, "control" | "subagents">): Session {
  const control = new RunControl();
  const sandbox = d.sandbox;
  const canWorktree = sandbox.capabilities.worktrees;
  let subagents: SubagentManager;
  subagents = new SubagentManager({
    policy: o.policy,
    maxConcurrency: o.maxConcurrency,
    pair: o.pair,
    resolvePair: o.resolvePair,
    canRun: sandbox.capabilities.shell,
    onUpdate: async (rec) => {
      await o.persistSubagent?.(rec);
      await d.emit({ type: "subagent", action: "update", subagent: rec });
    },
    createWorktree: canWorktree ? (name) => sandbox.createWorktree(name) : undefined,
    mergeWorktree: canWorktree ? (wt, rec) => sandbox.mergeWorktree(wt, `Albireo ${rec.role}: ${rec.brief.goal.slice(0, 60)}`) : undefined,
    discardWorktree: canWorktree ? (wt) => sandbox.removeWorktree(wt) : undefined,
    runChild: async ({ record, routing, control: childControl }) => {
      const res = await runHarness(
        {
          prompt: renderBrief(record.brief),
          history: [],
          workspaceContext: o.workspaceContext,
          pair: routing.pair,
          effort: routing.effort,
          dial: o.dial,
          tools: routing.tools,
          start: routing.start,
          mode: routing.mode,
          agent: record.role,
          brief: record.brief,
          depth: 1,
          subagentId: record.id,
          signOff: false,
          policy: "single",
          telemetryPair: o.telemetryPair || { id: o.pair.id, lead: o.pair.lead },
          baselineOverrides: o.baselineOverrides,
          maxSteps: 80,
          compactBudgetChars: o.compactBudgetChars,
        },
        {
          ...d,
          sandbox: scopedSandbox(sandbox, record.worktree),
          control: childControl,
          subagents: undefined,
          createPullRequest: undefined,
          record: (m) => d.record({ ...m, meta: { ...(m.meta || {}), subagentId: record.id } }),
          emit: (ev) => d.emit(ev),
          onUsage: async (u) => {
            await d.onUsage?.(u);
            await subagents.progress(record.id, { costUsd: u.telemetry.costUsd ?? 0, promptTokens: u.usage.promptTokens, cachedTokens: u.usage.cachedTokens, steps: 1 });
          },
        },
      );
      return res.receipt;
    },
  });
  return {
    control,
    subagents,
    apply: (cmd) => applyControl(cmd, control, subagents, d.spend),
    run: () =>
      runHarness(
        { ...o, depth: 0, subagentId: null, tools: null, start: "auto", mode: "session" },
        { ...d, control, subagents },
      ),
  };
}
