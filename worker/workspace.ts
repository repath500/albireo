// Albireo Workspace API: chat-first cloud coding sessions. Routes for tasks, files, VM runtimes
// (E2B / Daytona / Orbit / instant sandbox), durable Fusion runs (WorkspaceSession DO), live control,
// subagents, terminal, diffs, reverts and host-side GitHub PRs. The agent itself lives in worker/workspace/.
import { EFFORTS, PAIRS } from "./catalog";
import { createPullRequestHostSide, pushBranchHostSide } from "./workspace/github";
import {
  buildRuntime, computeStats, enqueueControl, getUserProviderSecret, insertMessage, listSubagents, LIVE_SESSIONS, loadFiles, loadMessages,
  isChatTask, loadTask, now, parseControl, persistControlSettings, predictedRuntime, prepareRun, publicTask, RUNTIME_PREFS, runtimePresence, runTask,
  type TaskRow, type WorkspaceEnv,
} from "./workspace/runtime";
import { d1FileStore, diffStat, sanitizePath, VirtualSandbox, type RuntimePreference, type SandboxRuntime } from "./workspace/sandbox";
import { autoTitle, CHAT_DEFAULT_TITLE } from "./workspace/chat";
import { asWebSearch } from "./workspace/search";
import { asPolicy, clampConcurrency } from "./workspace/subagents";

export type { WorkspaceEnv } from "./workspace/runtime";

/** Legacy context budget for trimOldToolOutput (kept for API compatibility; the harness uses compactContext). */
const CONTEXT_CHAR_BUDGET = 600_000;
const KEEP_RECENT_MESSAGES = 16;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/* ---------- Starter templates ---------- */
const TEMPLATES: Record<string, { title: string; files: Array<{ path: string; content: string }> }> = {
  web: {
    title: "Interactive web app",
    files: [
      {
        path: "index.html",
        content: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Albireo Sandbox</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <main class="app">
    <p class="eyebrow">Albireo Workspace Sandbox</p>
    <h1>Ready to build</h1>
    <p class="lead">Ask the Lead + Sidekick pair to build a UI, refactor code, or add features. Changes appear here live.</p>
    <div class="counter">
      <button id="dec" type="button">−</button>
      <span id="val">0</span>
      <button id="inc" type="button">+</button>
    </div>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
      },
      {
        path: "style.css",
        content: `* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  background: #f4efe6;
  color: #111622;
  font-family: system-ui, -apple-system, sans-serif;
}
.app {
  width: min(92vw, 460px);
  padding: 32px;
  background: #fff;
  border: 1px solid rgba(17, 22, 34, 0.12);
  border-radius: 12px;
  box-shadow: 0 20px 44px -24px rgba(17, 22, 34, 0.25);
}
.eyebrow {
  margin: 0 0 8px;
  font-size: 12px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #1446b8;
  font-weight: 600;
}
h1 { margin: 0 0 8px; font-size: 28px; }
.lead { margin: 0 0 24px; color: #565d6d; line-height: 1.5; }
.counter { display: inline-flex; align-items: center; gap: 16px; }
.counter button {
  width: 40px; height: 40px; border-radius: 8px;
  border: 1px solid rgba(17, 22, 34, 0.18); background: #fff;
  font-size: 20px; cursor: pointer;
}
.counter button:hover { background: #f4efe6; }
#val { font-size: 24px; font-weight: 600; min-width: 32px; text-align: center; }
`,
      },
      {
        path: "app.js",
        content: `let count = 0;
const val = document.getElementById("val");
document.getElementById("inc").addEventListener("click", () => {
  count += 1;
  val.textContent = String(count);
});
document.getElementById("dec").addEventListener("click", () => {
  count -= 1;
  val.textContent = String(count);
});
`,
      },
    ],
  },
  ts: {
    title: "Webhook retry service",
    files: [
      {
        path: "src/retry.ts",
        content: `export interface RetryConfig {
  maxAttempts: number;
  baseMs: number;
}

export async function sendWithRetry(
  deliver: () => Promise<{ status: number }>,
  cfg: RetryConfig = { maxAttempts: 3, baseMs: 200 },
): Promise<{ ok: boolean; attempts: number }> {
  let attempts = 0;
  while (attempts < cfg.maxAttempts) {
    attempts++;
    const res = await deliver();
    if (res.status < 500) return { ok: res.status < 400, attempts };
  }
  return { ok: false, attempts };
}
`,
      },
      {
        path: "test/retry.test.ts",
        content: `import assert from "node:assert/strict";
import { sendWithRetry } from "../src/retry";

// TODO: add exponential backoff test and max-attempts boundary test
export async function run() {
  let calls = 0;
  const r = await sendWithRetry(async () => ({ status: ++calls < 3 ? 503 : 200 }));
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 3);
}
`,
      },
    ],
  },
  blank: {
    title: "New coding task",
    files: [
      {
        path: "README.md",
        content: "# New Workspace\n\nDescribe what you want to build or add files from the sidebar.\n",
      },
    ],
  },
};

/* ---------- GitHub import (host-side, token stays in the Worker) ---------- */

/** Basenames (lowercased) that are real lockfiles and never worth importing. Matched on the basename
 * only: paths like `src/block.ts` or `src/unlock.css` contain "lock" but are ordinary source files. */
export const LOCKFILE_BASENAMES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "pnpm-workspace-lock.yaml", "bun.lockb", "bun.lock",
  "cargo.lock", "poetry.lock", "pipfile.lock", "gemfile.lock", "composer.lock", "go.sum", "flake.lock",
  "deno.lock", "uv.lock", "pdm.lock", "gradle.lockfile", "elm.lock", "pubspec.lock",
]);

export function isLockfilePath(p: string): boolean {
  const base = String(p || "").replace(/\\/g, "/").split("/").filter(Boolean).pop() || "";
  return LOCKFILE_BASENAMES.has(base.toLowerCase());
}

/** Imports a repo's importable files; `total` counts every eligible blob before the cap, for reporting. */
export async function importGitHubRepoDetailed(
  repoSlug: string,
  ghToken?: string | null,
): Promise<{ files: Array<{ path: string; content: string }>; total: number }> {
  const clean = repoSlug.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/|\/$/g, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) return { files: [], total: 0 };
  const headers: Record<string, string> = { "user-agent": "Albireo-Workspace/1.0", accept: "application/vnd.github+json" };
  if (ghToken) headers.authorization = `Bearer ${ghToken}`;
  const repoRes = await fetch(`https://api.github.com/repos/${clean}`, { headers });
  if (!repoRes.ok) return { files: [], total: 0 };
  const repoInfo = (await repoRes.json()) as { default_branch?: string };
  const branch = repoInfo.default_branch || "main";
  const treeRes = await fetch(`https://api.github.com/repos/${clean}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { headers });
  if (!treeRes.ok) return { files: [], total: 0 };
  const treeData = (await treeRes.json()) as { tree?: Array<{ path: string; type: string; size?: number }> };
  const allowedExt = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|html|css|json|md|yml|yaml|toml|sql|sh)$/i;
  const eligible = (treeData.tree || []).filter(
    (f) => f.type === "blob" && (f.size || 0) < 60_000 && allowedExt.test(f.path) && !f.path.includes("node_modules/") && !isLockfilePath(f.path),
  );
  const total = eligible.length;
  const candidates = eligible.slice(0, 80);

  const files: Array<{ path: string; content: string }> = [];
  await Promise.all(
    candidates.map(async (f) => {
      try {
        const contentRes = await fetch(`https://api.github.com/repos/${clean}/contents/${f.path}?ref=${encodeURIComponent(branch)}`, {
          headers: { ...headers, accept: "application/vnd.github.raw+json" },
        });
        if (contentRes.ok) {
          const text = await contentRes.text();
          files.push({ path: f.path, content: text });
        }
      } catch { /* skip unreadable file */ }
    }),
  );
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, total };
}

/**
 * Legacy in-place trimming (mutates earlier messages, which invalidates prompt caches). Kept exported for
 * compatibility; the harness uses the boundary-safe `compactContext` from workspace/fusion.ts instead.
 */
export function trimOldToolOutput(messages: Array<Record<string, unknown>>, budget = CONTEXT_CHAR_BUDGET, keepRecent = KEEP_RECENT_MESSAGES): number {
  const size = () => messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);
  let total = size();
  let trimmed = 0;
  const stub = "[older tool output trimmed to save context; call the tool again if you need it]";
  for (let i = 0; i < messages.length - keepRecent && total > budget; i++) {
    const m = messages[i];
    if (m.role !== "tool" || typeof m.content !== "string" || m.content === stub) continue;
    total -= m.content.length - stub.length;
    m.content = stub;
    trimmed++;
  }
  return trimmed;
}

/* ---------- Main Workspace Router ---------- */
const NDJSON_HEADERS = { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" };

function sessionStub(env: WorkspaceEnv, taskId: string): DurableObjectStub | null {
  const ns = env.WORKSPACE_SESSION as (DurableObjectNamespace & { getByName?: (name: string) => DurableObjectStub }) | undefined;
  if (!ns) return null;
  return typeof ns.getByName === "function" ? ns.getByName(taskId) : ns.get(ns.idFromName(taskId));
}

async function isLive(env: WorkspaceEnv, task: TaskRow): Promise<boolean> {
  const stub = sessionStub(env, task.id);
  if (stub) {
    try {
      const r = await stub.fetch(new Request("https://workspace-session/status"));
      const j = (await r.json()) as { live?: boolean };
      return Boolean(j.live);
    } catch {
      return false;
    }
  }
  return LIVE_SESSIONS.has(task.id);
}

/** Reads an NDJSON run stream to completion and returns its `done` event (non-streaming clients). */
async function collectDone(body: ReadableStream<Uint8Array> | null): Promise<Record<string, unknown> | null> {
  if (!body) return null;
  const text = await new Response(body).text();
  let done: Record<string, unknown> | null = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type === "done") done = ev;
    } catch { /* partial line */ }
  }
  return done;
}

/** Full task payload for non-streaming run responses (streaming `done` events stay slim; clients refetch). */
async function fullTaskPayload(env: WorkspaceEnv, taskId: string, userId: string) {
  const task = (await loadTask(env, taskId, userId))!;
  const msgs = await loadMessages(env, taskId);
  return {
    task: publicTask(task),
    files: await loadFiles(env, taskId),
    messages: msgs,
    stats: computeStats(msgs),
    subagents: await listSubagents(env, taskId),
  };
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

export async function handleWorkspace(
  req: Request,
  env: WorkspaceEnv,
  ctx: ExecutionContext,
  url: URL,
  userId: string,
): Promise<Response> {
  const path = url.pathname;

  // GET /api/workspace/bootstrap
  if (path === "/api/workspace/bootstrap" && req.method === "GET") {
    const [tasksRes, skyPairsRes, planRow, pkRows, userRow, presence] = await Promise.all([
      env.DB.prepare(
        `SELECT id, title, pair, effort, status, repo, runtime, runtimeKind, subagentPolicy, mode, webSearch, createdAt, updatedAt
         FROM workspace_task WHERE userId = ? ORDER BY updatedAt DESC LIMIT 30`,
      ).bind(userId).all(),
      env.DB.prepare(`SELECT slug, leadModel, sidekickModel, dial, effort, verified FROM sky_pair WHERE userId = ? ORDER BY updatedAt DESC`).bind(userId).all(),
      env.DB.prepare(`SELECT plan, comped, note FROM user_plan WHERE userId = ?`).bind(userId).first<{ plan: string; comped: number; note: string | null }>(),
      env.DB.prepare(`SELECT provider, last4, updatedAt FROM provider_key WHERE userId = ?`).bind(userId).all(),
      env.DB.prepare(`SELECT name, email FROM "user" WHERE id = ?`).bind(userId).first<{ name: string; email: string }>(),
      runtimePresence(env, userId),
    ]);

    const providers: Record<string, { last4: string; updatedAt: string }> = {};
    for (const r of pkRows.results as Array<{ provider: string; last4: string; updatedAt: string }>) {
      providers[r.provider] = { last4: r.last4, updatedAt: r.updatedAt };
    }

    const featuredPairs = ["albireo/mira", "albireo/vega", "albireo/rigel", "albireo/deneb", "albireo/altair", "albireo/sirius", "albireo/free"]
      .map((id) => id.replace("albireo/", ""))
      .filter((key) => PAIRS[key])
      .map((key) => ({ id: PAIRS[key].id, label: PAIRS[key].label, group: PAIRS[key].group, lead: PAIRS[key].lead, sidekick: PAIRS[key].sidekick }));

    return json({
      user: userRow || { name: "", email: "" },
      tasks: tasksRes.results,
      pairs: featuredPairs,
      skyPairs: skyPairsRes.results,
      plan: planRow ? { tier: planRow.plan, comped: Boolean(planRow.comped), note: planRow.note } : { tier: "free", comped: false, note: null },
      hasOpenRouterKey: Boolean(providers.openrouter),
      providers,
      runtimes: presence,
      durable: Boolean(env.WORKSPACE_SESSION),
    });
  }

  // GET /api/workspace/github-repos — list user's GitHub repos when GitHub token is saved
  if (path === "/api/workspace/github-repos" && req.method === "GET") {
    const ghToken = await getUserProviderSecret(env, userId, "github");
    if (!ghToken) return json({ connected: false, repos: [] });
    const ghRes = await fetch("https://api.github.com/user/repos?sort=updated&per_page=20&affiliation=owner,collaborator", {
      headers: { "user-agent": "Albireo-Workspace/1.0", accept: "application/vnd.github+json", authorization: `Bearer ${ghToken}` },
    });
    if (!ghRes.ok) return json({ connected: true, repos: [], error: `GitHub API returned ${ghRes.status}` });
    const raw = (await ghRes.json()) as Array<{ full_name: string; private: boolean; default_branch: string; description: string | null }>;
    return json({ connected: true, repos: raw.map((r) => ({ fullName: r.full_name, private: r.private, defaultBranch: r.default_branch, description: r.description })) });
  }

  // POST /api/workspace/tasks
  if (path === "/api/workspace/tasks" && req.method === "POST") {
    const body = await readJson(req);
    // Chat Mode: no starter files, no repo import, no runtime. Titled from the first prompt.
    if (body.mode === "chat") {
      const prompt = typeof body.prompt === "string" ? body.prompt : "";
      const explicit = typeof body.title === "string" ? body.title.trim().slice(0, 80) : "";
      const title = explicit || (prompt.trim() ? autoTitle(prompt) : CHAT_DEFAULT_TITLE);
      const pair = String(body.pair || "albireo/mira").trim();
      const effort = EFFORTS.has(String(body.effort || "medium").toLowerCase()) ? String(body.effort).toLowerCase() : "medium";
      const webSearch = asWebSearch(body.webSearch);
      const spendCap = numOrNull(body.spendCapUsd);
      const id = crypto.randomUUID();
      const t = now();
      await env.DB.prepare(
        `INSERT INTO workspace_task (id, userId, title, pair, effort, status, repo, createdAt, updatedAt, runtime, subagentPolicy, maxConcurrency, spendCapUsd, signOff, mode, webSearch)
         VALUES (?, ?, ?, ?, ?, 'idle', NULL, ?, ?, 'none', 'single', 1, ?, 0, 'chat', ?)`,
      ).bind(id, userId, title, pair, effort, t, t, spendCap, webSearch).run();
      const task = (await loadTask(env, id, userId))!;
      return json({ task: publicTask(task), files: [], messages: [], stats: computeStats([]), subagents: [], runtime: await predictedRuntime(env, task) }, 201);
    }
    const tplKey = typeof body.template === "string" && TEMPLATES[body.template] ? body.template : "web";
    const repo = typeof body.repo === "string" ? body.repo.trim() : "";
    let files = TEMPLATES[tplKey].files;
    let defaultTitle = TEMPLATES[tplKey].title;
    let importInfo: { imported: number; total: number } | null = null;

    if (repo) {
      const ghToken = await getUserProviderSecret(env, userId, "github");
      const imported = await importGitHubRepoDetailed(repo, ghToken);
      if (!imported.files.length) {
        return json({
          error: "repo_import_failed",
          message: ghToken
            ? `Could not load files from "${repo}". Check repository name and token permissions.`
            : `Could not load files from "${repo}". If it is private, connect GitHub in Environment Setup first.`,
        }, 400);
      }
      files = imported.files;
      importInfo = { imported: imported.files.length, total: imported.total };
      defaultTitle = repo;
    }

    const title = String(body.title || defaultTitle).trim().slice(0, 80) || defaultTitle;
    const pair = String(body.pair || "albireo/mira").trim();
    const effort = EFFORTS.has(String(body.effort || "medium").toLowerCase()) ? String(body.effort).toLowerCase() : "medium";
    const runtime = typeof body.runtime === "string" && RUNTIME_PREFS.has(body.runtime as RuntimePreference) ? body.runtime : "auto";
    const policy = asPolicy(body.subagentPolicy);
    const maxConcurrency = clampConcurrency(body.maxConcurrency);
    const spendCap = numOrNull(body.spendCapUsd);
    const signOff = body.signOff === false ? 0 : 1;
    const id = crypto.randomUUID();
    const t = now();

    await env.DB.prepare(
      `INSERT INTO workspace_task (id, userId, title, pair, effort, status, repo, createdAt, updatedAt, runtime, subagentPolicy, maxConcurrency, spendCapUsd, signOff)
       VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, userId, title, pair, effort, repo || null, t, t, runtime, policy, maxConcurrency, spendCap, signOff).run();

    for (const f of files) {
      await env.DB.prepare(`INSERT INTO workspace_file (id, taskId, path, content, originalContent, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), id, f.path, f.content, f.content, t).run();
    }

    const task = (await loadTask(env, id, userId))!;
    return json({ task: publicTask(task), files: await loadFiles(env, id), messages: [], stats: computeStats([]), subagents: [], runtime: await predictedRuntime(env, task), ...(importInfo ? { import: importInfo } : {}) }, 201);
  }

  // Task-scoped routes: /api/workspace/tasks/:id[/sub]
  const m = path.match(/^\/api\/workspace\/tasks\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/);
  if (!m) return json({ error: "not_found" }, 404);
  const taskId = m[1];
  const sub = m[2] || "";

  const task = await loadTask(env, taskId, userId);
  if (!task) return json({ error: "not_found" }, 404);

  // GET /api/workspace/tasks/:id
  if (!sub && req.method === "GET") {
    const live = await isLive(env, task);
    if (task.status === "running" && !live) {
      // The run's isolate or object went away mid-run: unstick the session.
      await env.DB.prepare(`UPDATE workspace_task SET status = 'idle' WHERE id = ?`).bind(taskId).run();
      task.status = "idle";
    }
    const [files, msgs, subagents, runtime] = await Promise.all([loadFiles(env, taskId), loadMessages(env, taskId), listSubagents(env, taskId), predictedRuntime(env, task)]);
    return json({ task: publicTask(task), files, messages: msgs, stats: computeStats(msgs), subagents, runtime, live });
  }

  // PATCH /api/workspace/tasks/:id
  if (!sub && req.method === "PATCH") {
    const body = await readJson(req);
    const next = { ...task };
    if (typeof body.title === "string" && body.title.trim()) next.title = body.title.trim().slice(0, 80);
    if (typeof body.pair === "string" && body.pair.trim()) next.pair = body.pair.trim();
    if (typeof body.effort === "string" && EFFORTS.has(body.effort.toLowerCase())) next.effort = body.effort.toLowerCase();
    if (typeof body.runtime === "string" && RUNTIME_PREFS.has(body.runtime as RuntimePreference)) next.runtime = body.runtime;
    if (body.subagentPolicy !== undefined) next.subagentPolicy = asPolicy(body.subagentPolicy, asPolicy(task.subagentPolicy));
    if (body.maxConcurrency !== undefined) next.maxConcurrency = clampConcurrency(body.maxConcurrency, task.maxConcurrency);
    if (body.spendCapUsd !== undefined) next.spendCapUsd = numOrNull(body.spendCapUsd);
    if (body.signOff !== undefined) next.signOff = body.signOff ? 1 : 0;
    if (body.dial === "eco" || body.dial === "balanced" || body.dial === "max") next.dial = body.dial;
    if (body.webSearch !== undefined) next.webSearch = asWebSearch(body.webSearch, asWebSearch(task.webSearch));
    if (isChatTask(task)) next.runtime = task.runtime; // chats never get a runtime
    const t = now();
    await env.DB.prepare(
      `UPDATE workspace_task SET title = ?, pair = ?, effort = ?, runtime = ?, subagentPolicy = ?, maxConcurrency = ?, spendCapUsd = ?, signOff = ?, dial = ?, webSearch = ?, updatedAt = ?
       WHERE id = ? AND userId = ?`,
    ).bind(next.title, next.pair, next.effort, next.runtime, next.subagentPolicy, next.maxConcurrency, next.spendCapUsd, next.signOff, next.dial, next.webSearch, t, taskId, userId).run();
    next.updatedAt = t;
    return json({ ok: true, task: publicTask(next), runtime: await predictedRuntime(env, next) });
  }

  // DELETE /api/workspace/tasks/:id
  if (!sub && req.method === "DELETE") {
    await env.DB.prepare(`DELETE FROM workspace_task WHERE id = ? AND userId = ?`).bind(taskId, userId).run();
    return json({ ok: true });
  }

  // Chat sessions have no files, runtime, terminal, diffs or PRs.
  const CODE_ONLY = new Set(["files", "tree", "file", "changes", "revert", "exec", "pr", "push", "preview", "pause-vm"]);
  if (isChatTask(task) && CODE_ONLY.has(sub)) {
    return json({ error: "chat_session", message: "This is a Chat session: files, runtimes and terminals are only available in Code sessions." }, 409);
  }

  // PUT /api/workspace/tasks/:id/files (instant sandbox file save)
  if (sub === "files" && req.method === "PUT") {
    const body = await readJson(req);
    const filePath = sanitizePath(String(body.path || ""));
    if (!filePath) return json({ error: "bad_path", message: "Enter a valid relative file path." }, 400);
    if (typeof body.content !== "string") return json({ error: "bad_request", message: "File content is required (send a string; use an empty string to clear a file)." }, 400);
    const content = body.content;
    const t = now();
    await new VirtualSandbox(d1FileStore(env.DB, taskId)).writeFile(filePath, content);
    await env.DB.prepare(`UPDATE workspace_task SET updatedAt = ? WHERE id = ?`).bind(t, taskId).run();
    return json({ ok: true, files: await loadFiles(env, taskId) });
  }

  // DELETE /api/workspace/tasks/:id/files?path=...
  if (sub === "files" && req.method === "DELETE") {
    const filePath = sanitizePath(url.searchParams.get("path") || "");
    if (!filePath) return json({ error: "bad_path" }, 400);
    await new VirtualSandbox(d1FileStore(env.DB, taskId)).deleteFile(filePath);
    return json({ ok: true, files: await loadFiles(env, taskId) });
  }

  // GET /api/workspace/tasks/:id/subagents
  if (sub === "subagents" && req.method === "GET") {
    return json({ subagents: await listSubagents(env, taskId) });
  }

  // POST /api/workspace/tasks/:id/control — pause / resume / steer / promote / cancel / kill / spend cap / concurrency
  if (sub === "control" && req.method === "POST") {
    const cmd = parseControl(await readJson(req));
    if (!cmd) return json({ error: "bad_action", message: "Unknown control action." }, 400);
    if ((cmd.action === "steer") && !cmd.text) return json({ error: "empty_text", message: "Write guidance to send." }, 400);
    const stub = sessionStub(env, taskId);
    let live = false;
    let ok = false;
    if (stub) {
      const r = await stub.fetch(new Request("https://workspace-session/control", { method: "POST", body: JSON.stringify(cmd) }));
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; live?: boolean };
      live = Boolean(j.live);
      ok = Boolean(j.ok);
    } else {
      const sess = LIVE_SESSIONS.get(taskId);
      if (sess) {
        live = true;
        ok = await sess.apply(cmd);
      } else if (task.status === "running") {
        // The run lives on another isolate: queue it; the run polls before each step.
        await enqueueControl(env, task, cmd);
        live = true;
        ok = true;
      }
    }
    await persistControlSettings(env, task, cmd, live);
    if (!live && (cmd.action === "set_spend_cap" || cmd.action === "set_concurrency" || cmd.action === "approve_spend")) ok = true;
    const fresh = (await loadTask(env, taskId, userId))!;
    return json({ ok, live, action: cmd.action, task: publicTask(fresh) });
  }

  // GET /api/workspace/tasks/:id/events?after=N — reattach to a durable run (replay + live tail)
  if (sub === "events" && req.method === "GET") {
    const stub = sessionStub(env, taskId);
    if (!stub) return json({ live: LIVE_SESSIONS.has(taskId), durable: false });
    const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
    const r = await stub.fetch(new Request(`https://workspace-session/events?after=${after}`));
    return new Response(r.body, { headers: NDJSON_HEADERS });
  }

  // Sandbox-backed routes build (or resume) the session runtime.
  const withRuntime = async (fn: (rt: SandboxRuntime) => Promise<Response>) => {
    try {
      return await fn(await buildRuntime(env, task));
    } catch (e) {
      return json({ error: "runtime_error", message: e instanceof Error ? e.message : "Sandbox unavailable." }, 502);
    }
  };

  // GET /api/workspace/tasks/:id/tree?glob=
  if (sub === "tree" && req.method === "GET") {
    return withRuntime(async (rt) => json({ runtime: rt.info(), files: await rt.listFiles({ glob: url.searchParams.get("glob") || undefined, limit: 3000 }) }));
  }

  // GET /api/workspace/tasks/:id/file?path=&start=&end=   ·   PUT (Quick Edit) { path, content }
  if (sub === "file" && (req.method === "GET" || req.method === "PUT")) {
    if (req.method === "GET") {
      const p = sanitizePath(url.searchParams.get("path") || "");
      if (!p) return json({ error: "bad_path" }, 400);
      return withRuntime(async (rt) => {
        const r = await rt.readFile(p, { startLine: Number(url.searchParams.get("start")) || undefined, endLine: Number(url.searchParams.get("end")) || undefined });
        return r ? json({ path: p, ...r }) : json({ error: "not_found" }, 404);
      });
    }
    const body = await readJson(req);
    const p = sanitizePath(String(body.path || ""));
    if (!p || typeof body.content !== "string") return json({ error: "bad_request", message: "path and content are required." }, 400);
    return withRuntime(async (rt) => {
      const w = await rt.writeFile(p, body.content as string);
      await env.DB.prepare(`UPDATE workspace_task SET updatedAt = ? WHERE id = ?`).bind(now(), taskId).run();
      return json({ ok: true, path: p, created: w.created, diff: diffStat(w.before, body.content as string) });
    });
  }

  // GET /api/workspace/tasks/:id/changes — changed files with contents for the diff viewer
  if (sub === "changes" && req.method === "GET") {
    return withRuntime(async (rt) => {
      const files = await rt.changedFiles();
      return json({
        runtime: rt.info(),
        files: files.map((f) => {
          const d = diffStat(f.originalContent, f.content ?? "");
          const cap = (s: string | null) => (s !== null && s.length > 200_000 ? s.slice(0, 200_000) : s);
          return { path: f.path, status: f.content === null ? "deleted" : f.originalContent === "" ? "added" : "modified", added: d.added, removed: d.removed, content: cap(f.content), originalContent: cap(f.originalContent) };
        }),
        prUrl: task.prUrl,
        repo: task.repo,
      });
    });
  }

  // POST /api/workspace/tasks/:id/revert { path }
  if (sub === "revert" && req.method === "POST") {
    const body = await readJson(req);
    const p = sanitizePath(String(body.path || ""));
    if (!p) return json({ error: "bad_path" }, 400);
    return withRuntime(async (rt) => {
      const ok = await rt.revertFile(p);
      if (ok) await insertMessage(env, taskId, task.runId, { kind: "notice", role: null, model: null, reason: "revert", content: `Reverted ${p}`, meta: { path: p, tool: "revert" } });
      return json({ ok, path: p, files: rt.kind === "virtual" ? await loadFiles(env, taskId) : undefined });
    });
  }

  // POST /api/workspace/tasks/:id/exec { command, timeout_s } — Terminal tab
  if (sub === "exec" && req.method === "POST") {
    const body = await readJson(req);
    const command = String(body.command || "").trim().slice(0, 4000);
    if (!command) return json({ error: "empty_command", message: "Enter a command." }, 400);
    return withRuntime(async (rt) => {
      if (!rt.capabilities.shell) return json({ error: "no_shell", message: "Shell commands need a VM runtime (E2B, Daytona or Orbit). Connect one in Environment." }, 409);
      const timeoutMs = Math.min(600, Math.max(1, Number(body.timeout_s) || 120)) * 1000;
      const r = await rt.exec(command, { timeoutMs });
      const out = { command, exitCode: r.exitCode, stdout: r.stdout.slice(-60_000), stderr: r.stderr.slice(-20_000), durationMs: r.durationMs, timedOut: r.timedOut };
      const msg = await insertMessage(env, taskId, task.runId, {
        kind: "terminal", role: "user", model: null, reason: "user_exec", content: command,
        meta: { tool: "run_command", command, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut, stdoutTail: r.stdout.slice(-8000), stderrTail: r.stderr.slice(-4000) },
      });
      return json({ ok: r.exitCode === 0, ...out, message: msg });
    });
  }

  // POST /api/workspace/tasks/:id/pr { title, body, branch, draft }   ·   /push { branch, title }
  if ((sub === "pr" || sub === "push") && req.method === "POST") {
    const body = await readJson(req);
    const token = await getUserProviderSecret(env, userId, "github");
    if (!token) return json({ error: "github_not_connected", message: "Connect GitHub in Environment to push branches and open pull requests." }, 409);
    if (!task.repo) return json({ error: "no_repo", message: "This session is not linked to a GitHub repository. Import a repo to open pull requests." }, 409);
    return withRuntime(async (rt) => {
      const files = await rt.changedFiles();
      const title = String(body.title || `Albireo: ${task.title}`).slice(0, 200);
      try {
        if (sub === "push") {
          const r = await pushBranchHostSide({ token, repo: task.repo!, title, branch: typeof body.branch === "string" ? body.branch : undefined, files, seed: taskId });
          await insertMessage(env, taskId, task.runId, { kind: "pr", role: null, model: null, reason: "push", content: `Pushed ${r.branch}`, meta: { branch: r.branch, url: r.url, files: files.length } });
          return json({ ok: true, ...r });
        }
        const pr = await createPullRequestHostSide({
          token, repo: task.repo!, title, body: typeof body.body === "string" ? body.body : undefined,
          branch: typeof body.branch === "string" ? body.branch : undefined, draft: body.draft === true, files, seed: taskId,
        });
        await env.DB.prepare(`UPDATE workspace_task SET prUrl = ?, updatedAt = ? WHERE id = ?`).bind(pr.url, now(), taskId).run();
        await insertMessage(env, taskId, task.runId, { kind: "pr", role: null, model: null, reason: "pull_request", content: title, meta: { pr, files: files.length } });
        return json({ ok: true, ...pr });
      } catch (e) {
        return json({ error: "github_error", message: e instanceof Error ? e.message : "GitHub request failed." }, 502);
      }
    });
  }

  // GET /api/workspace/tasks/:id/preview?port=3000
  if (sub === "preview" && req.method === "GET") {
    return withRuntime(async (rt) => json({ runtime: rt.info(), url: await rt.previewUrl(Number(url.searchParams.get("port")) || 3000), mode: rt.capabilities.preview }));
  }

  // POST /api/workspace/tasks/:id/pause-vm — hibernate the VM (memory + disk kept where supported)
  if (sub === "pause-vm" && req.method === "POST") {
    return withRuntime(async (rt) => {
      await rt.pause();
      return json({ ok: true, runtime: rt.info() });
    });
  }

  // POST /api/workspace/tasks/:id/run — Fusion agent run.
  // Durable (WorkspaceSession DO) when bound; otherwise direct. Streams NDJSON events when the client
  // sends `accept: application/x-ndjson`; otherwise returns one JSON body.
  if (sub === "run" && req.method === "POST") {
    const body = await readJson(req);
    const prompt = String(body.prompt || "").trim();
    if (!prompt) return json({ error: "empty_prompt", message: "Write a message for the agent." }, 400);
    const prep = await prepareRun(env, task, { pair: typeof body.pair === "string" ? body.pair : undefined, effort: typeof body.effort === "string" ? body.effort : undefined });
    const webSearch = typeof body.webSearch === "string" ? asWebSearch(body.webSearch) : undefined;
    if (!prep.ok) return json({ error: prep.error, message: prep.message }, prep.status);
    const wantsStream = (req.headers.get("accept") || "").includes("application/x-ndjson");

    const stub = body.direct === true ? null : sessionStub(env, taskId);
    if (stub) {
      // Pass the already-resolved prep (pair/key/allowance) so the DO does not prepare the run twice.
      const r = await stub.fetch(new Request("https://workspace-session/start", {
        method: "POST",
        body: JSON.stringify({ taskId, userId, prompt, pair: prep.pairId, effort: prep.effort, webSearch, prep }),
      }));
      if (r.status === 409) return json(await r.json(), 409);
      if (wantsStream) return new Response(r.body, { headers: NDJSON_HEADERS });
      const done = await collectDone(r.body);
      const full = await fullTaskPayload(env, taskId, userId).catch(() => null);
      if (done && done.ok) return json({ ok: true, ...full, runtime: done.runtime, status: done.status });
      return json({ error: "agent_error", ...(done || {}), ...(full || {}) }, 502);
    }

    const abort = new AbortController();
    const enc = new TextEncoder();
    const ts = new TransformStream<Uint8Array, Uint8Array>();
    const writer = ts.writable.getWriter();
    let closed = false;
    const emit = async (ev: Record<string, unknown>) => {
      if (!wantsStream || closed) return;
      try {
        await writer.write(enc.encode(JSON.stringify({ taskId, ...ev }) + "\n"));
      } catch {
        // The client went away: stop the run (direct mode cannot outlive the request).
        closed = true;
        abort.abort();
      }
    };
    const params = { taskId, userId, prompt, pair: prep.pairId, effort: prep.effort, webSearch, prep, emit, waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p), signal: abort.signal, pollQueue: true };

    if (!wantsStream) {
      const out = await runTask(env, params);
      const full = await fullTaskPayload(env, taskId, userId).catch(() => null);
      const bodyOut = { ...full, runtime: out.payload.runtime, status: out.payload.status };
      return out.error ? json({ error: "agent_error", message: out.error, ...bodyOut }, 502) : json({ ok: true, ...bodyOut });
    }

    ctx.waitUntil((async () => {
      try {
        const out = await runTask(env, params);
        await emit({ type: "done", ok: !out.error, message: out.error, ...out.payload });
      } catch (e) {
        await env.DB.prepare(`UPDATE workspace_task SET status = 'idle' WHERE id = ?`).bind(taskId).run().catch(() => {});
        await emit({ type: "done", ok: false, message: e instanceof Error ? e.message : "Agent run failed." });
      } finally {
        try { await writer.close(); } catch { /* client gone */ }
      }
    })());
    return new Response(ts.readable, { headers: NDJSON_HEADERS });
  }

  return json({ error: "not_found" }, 404);
}
