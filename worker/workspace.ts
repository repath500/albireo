// Albireo Live Coding Workspace API: tasks, virtual sandbox files, and Lead/Sidekick tool-calling loop.
import { EFFORTS, PAIRS, SKY_CATALOG } from "./catalog";
import { decideRoute, decryptSecret, type GatewayEnv, resolvePairForUser, sidekickFailure } from "./gateway";

const PAID_PLANS = new Set(["starter", "pro", "ultra"]);
// No cap on turns: a run continues until the agent finishes, the user presses Stop or the
// client disconnects. Runs on the platform key are bounded by the plan's monthly allowance.
/** Monthly Workspace usage included with each plan, in EUR (pricing page: Pro €100, Ultra €300). */
const PLAN_ALLOWANCE_EUR: Record<string, number> = { starter: 15, pro: 100, ultra: 300 };
/** Identical consecutive tool-call turns before a run is treated as stuck. */
const STUCK_REPEATS = 4;
/** Approximate context budget in characters before older tool output is trimmed (~150k tokens). */
const CONTEXT_CHAR_BUDGET = 600_000;
const KEEP_RECENT_MESSAGES = 16;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const now = () => new Date().toISOString();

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

/* ---------- Utilities ---------- */
function sanitizePath(raw: string): string | null {
  const clean = raw.trim().replace(/^\/+/, "").replace(/\\/g, "/");
  if (!clean || clean.length > 180 || clean.includes("..") || clean.startsWith(".git/")) return null;
  return clean;
}

function diffStat(before: string, after: string): { added: number; removed: number } {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const aCounts = new Map<string, number>();
  for (const line of a) aCounts.set(line, (aCounts.get(line) || 0) + 1);
  let common = 0;
  for (const line of b) {
    const n = aCounts.get(line) || 0;
    if (n > 0) {
      common++;
      aCounts.set(line, n - 1);
    }
  }
  return { added: Math.max(0, b.length - common), removed: Math.max(0, a.length - common) };
}

async function importGitHubRepo(repoSlug: string, ghToken?: string | null): Promise<Array<{ path: string; content: string }>> {
  const clean = repoSlug.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/|\/$/g, "");
  if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) return [];
  const headers: Record<string, string> = { "user-agent": "Albireo-Workspace/1.0", accept: "application/vnd.github+json" };
  if (ghToken) headers.authorization = `Bearer ${ghToken}`;
  const repoRes = await fetch(`https://api.github.com/repos/${clean}`, { headers });
  if (!repoRes.ok) return [];
  const repoInfo = (await repoRes.json()) as { default_branch?: string };
  const branch = repoInfo.default_branch || "main";
  const treeRes = await fetch(`https://api.github.com/repos/${clean}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { headers });
  if (!treeRes.ok) return [];
  const treeData = (await treeRes.json()) as { tree?: Array<{ path: string; type: string; size?: number }> };
  const allowedExt = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|html|css|json|md|yml|yaml|toml|sql|sh)$/i;
  const candidates = (treeData.tree || [])
    .filter((f) => f.type === "blob" && (f.size || 0) < 60_000 && allowedExt.test(f.path) && !f.path.includes("node_modules/") && !f.path.includes("lock"))
    .slice(0, 80);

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
  return files;
}

async function getUserProviderSecret(env: GatewayEnv, userId: string, provider: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT ciphertext, iv FROM provider_key WHERE userId = ? AND provider = ?`,
  ).bind(userId, provider).first<{ ciphertext: string; iv: string }>();
  if (!row) return null;
  try {
    return await decryptSecret(env, row.ciphertext, row.iv, `${userId}:${provider}`);
  } catch {
    return null;
  }
}

const WORKSPACE_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List all file paths currently in the workspace sandbox.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the full contents of a file in the workspace sandbox.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Relative file path, e.g. index.html or src/retry.ts" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file in the workspace sandbox with complete contents.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path" },
          content: { type: "string", description: "Complete new file contents" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace one exact, unique snippet of an existing file. Prefer this over write_file for small changes.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path" },
          old_str: { type: "string", description: "Exact text to replace; must occur exactly once in the file" },
          new_str: { type: "string", description: "Replacement text" },
        },
        required: ["path", "old_str", "new_str"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a file from the workspace sandbox.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Relative file path to remove" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search for a case-insensitive substring across all files in the workspace sandbox.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Search string" } },
        required: ["query"],
      },
    },
  },
];

function computeStats(messages: Array<{ kind: string; role: string | null; metaJson: string | null }>) {
  let costUsd = 0;
  let turns = 0;
  let leadTurns = 0;
  let sidekickTurns = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  for (const m of messages) {
    if (m.kind === "user") continue;
    let meta: Record<string, unknown> = {};
    try { meta = m.metaJson ? JSON.parse(m.metaJson) : {}; } catch { /* ignore */ }
    if (typeof meta.costUsd === "number") costUsd += meta.costUsd;
    if (typeof meta.promptTokens === "number") promptTokens += meta.promptTokens;
    if (typeof meta.cachedTokens === "number") cachedTokens += meta.cachedTokens;
    if (meta.turnCounted || (m.kind === "assistant" && typeof meta.latencyMs === "number")) {
      turns++;
      if (m.role === "lead") leadTurns++;
      else if (m.role === "sidekick") sidekickTurns++;
    }
  }
  const cacheHitPct = promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0;
  return { costUsd, turns, leadTurns, sidekickTurns, promptTokens, cachedTokens, cacheHitPct };
}

function estimateCostUsd(modelId: string, promptTok: number, compTok: number): number {
  const found = SKY_CATALOG.find((m) => m.id === modelId);
  if (!found) return 0;
  return (promptTok * found.inputUsd + compTok * found.outputUsd) / 1_000_000;
}

async function resolveUserOpenRouterKey(env: GatewayEnv, userId: string, isFreePair: boolean): Promise<{ key: string | null; error?: string; status?: number; platform?: boolean; plan?: string }> {
  const pkRow = await env.DB.prepare(
    `SELECT ciphertext, iv FROM provider_key WHERE userId = ? AND provider = 'openrouter'`,
  ).bind(userId).first<{ ciphertext: string; iv: string }>();
  if (pkRow) {
    try {
      return { key: await decryptSecret(env, pkRow.ciphertext, pkRow.iv, `${userId}:openrouter`) };
    } catch {
      return { key: null, error: "Could not decrypt your saved OpenRouter key.", status: 500 };
    }
  }
  const planRow = await env.DB.prepare(`SELECT plan FROM user_plan WHERE userId = ?`).bind(userId).first<{ plan: string }>();
  const hasPaidPlan = PAID_PLANS.has(planRow?.plan || "free");
  if (isFreePair || hasPaidPlan || env.ALLOW_PLATFORM_KEY_PAID === "1") {
    if (env.OPENROUTER_API_KEY) return { key: env.OPENROUTER_API_KEY, platform: true, plan: planRow?.plan || "free" };
    return { key: null, error: "Platform OpenRouter key is not configured. Save your own key on /account.html.", status: 503 };
  }
  return {
    key: null,
    error: "This pair requires a paid tier or your own OpenRouter key saved at /account.html. You can also switch to albireo/free.",
    status: 402,
  };
}

/** Upstream spend this calendar month (UTC) across the user's workspace and API usage, in USD. */
async function monthSpendUsd(env: GatewayEnv, userId: string): Promise<number> {
  const d = new Date();
  const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(costUsd), 0) AS spent FROM usage_log WHERE userId = ? AND createdAt >= ?`)
    .bind(userId, monthStart).first<{ spent: number }>();
  return Number(row?.spent || 0);
}

/** Replace the oldest tool outputs with a stub once the conversation outgrows the context budget. */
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
export async function handleWorkspace(
  req: Request,
  env: GatewayEnv,
  ctx: ExecutionContext,
  url: URL,
  userId: string,
): Promise<Response> {
  const path = url.pathname;

  // GET /api/workspace/bootstrap
  if (path === "/api/workspace/bootstrap" && req.method === "GET") {
    const [tasksRes, skyPairsRes, planRow, pkRows, userRow] = await Promise.all([
      env.DB.prepare(
        `SELECT id, title, pair, effort, status, repo, createdAt, updatedAt
         FROM workspace_task WHERE userId = ? ORDER BY updatedAt DESC LIMIT 30`,
      ).bind(userId).all(),
      env.DB.prepare(
        `SELECT slug, leadModel, sidekickModel, dial, effort, verified
         FROM sky_pair WHERE userId = ? ORDER BY updatedAt DESC`,
      ).bind(userId).all(),
      env.DB.prepare(`SELECT plan, comped, note FROM user_plan WHERE userId = ?`).bind(userId).first<{ plan: string; comped: number; note: string | null }>(),
      env.DB.prepare(`SELECT provider, last4, updatedAt FROM provider_key WHERE userId = ?`).bind(userId).all(),
      env.DB.prepare(`SELECT name, email FROM "user" WHERE id = ?`).bind(userId).first<{ name: string; email: string }>(),
    ]);

    const providers: Record<string, { last4: string; updatedAt: string }> = {};
    for (const r of pkRows.results as Array<{ provider: string; last4: string; updatedAt: string }>) {
      providers[r.provider] = { last4: r.last4, updatedAt: r.updatedAt };
    }

    const featuredPairs = [
      "albireo/vega",
      "albireo/rigel",
      "albireo/deneb",
      "albireo/altair",
      "albireo/mira",
      "albireo/sirius",
      "albireo/free",
    ]
      .filter((id) => PAIRS[id])
      .map((id) => ({
        id,
        label: PAIRS[id].label,
        group: PAIRS[id].group,
        lead: PAIRS[id].lead,
        sidekick: PAIRS[id].sidekick,
      }));

    return json({
      user: userRow || { name: "", email: "" },
      tasks: tasksRes.results,
      pairs: featuredPairs,
      skyPairs: skyPairsRes.results,
      plan: planRow ? { tier: planRow.plan, comped: Boolean(planRow.comped), note: planRow.note } : { tier: "free", comped: false, note: null },
      hasOpenRouterKey: Boolean(providers.openrouter),
      providers,
    });
  }

  // GET /api/workspace/github-repos — list user's GitHub repos when GitHub token is saved
  if (path === "/api/workspace/github-repos" && req.method === "GET") {
    const ghToken = await getUserProviderSecret(env, userId, "github");
    if (!ghToken) return json({ connected: false, repos: [] });
    const ghRes = await fetch("https://api.github.com/user/repos?sort=updated&per_page=20&affiliation=owner,collaborator", {
      headers: {
        "user-agent": "Albireo-Workspace/1.0",
        accept: "application/vnd.github+json",
        authorization: `Bearer ${ghToken}`,
      },
    });
    if (!ghRes.ok) return json({ connected: true, repos: [], error: `GitHub API returned ${ghRes.status}` });
    const raw = (await ghRes.json()) as Array<{ full_name: string; private: boolean; default_branch: string; description: string | null }>;
    return json({
      connected: true,
      repos: raw.map((r) => ({ fullName: r.full_name, private: r.private, defaultBranch: r.default_branch, description: r.description })),
    });
  }

  // POST /api/workspace/tasks
  if (path === "/api/workspace/tasks" && req.method === "POST") {
    const body = await readJson(req);
    const tplKey = typeof body.template === "string" && TEMPLATES[body.template] ? body.template : "web";
    const repo = typeof body.repo === "string" ? body.repo.trim() : "";
    let files = TEMPLATES[tplKey].files;
    let defaultTitle = TEMPLATES[tplKey].title;

    if (repo) {
      const ghToken = await getUserProviderSecret(env, userId, "github");
      const imported = await importGitHubRepo(repo, ghToken);
      if (!imported.length) {
        return json({
          error: "repo_import_failed",
          message: ghToken
            ? `Could not load files from "${repo}". Check repository name and token permissions.`
            : `Could not load files from "${repo}". If it is private, connect GitHub in Environment Setup first.`,
        }, 400);
      }
      files = imported;
      defaultTitle = repo;
    }

    const title = String(body.title || defaultTitle).trim().slice(0, 80) || defaultTitle;
    const pair = String(body.pair || "albireo/vega").trim();
    const effort = EFFORTS.has(String(body.effort || "medium").toLowerCase()) ? String(body.effort).toLowerCase() : "medium";
    const id = crypto.randomUUID();
    const t = now();

    await env.DB.prepare(
      `INSERT INTO workspace_task (id, userId, title, pair, effort, status, repo, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?)`,
    ).bind(id, userId, title, pair, effort, repo || null, t, t).run();

    for (const f of files) {
      await env.DB.prepare(
        `INSERT INTO workspace_file (id, taskId, path, content, originalContent, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), id, f.path, f.content, f.content, t).run();
    }

    const task = { id, userId, title, pair, effort, status: "idle", repo: repo || null, createdAt: t, updatedAt: t };
    const savedFiles = await env.DB.prepare(
      `SELECT id, path, content, originalContent, updatedAt FROM workspace_file WHERE taskId = ? ORDER BY path ASC`,
    ).bind(id).all();
    return json({ task, files: savedFiles.results, messages: [], stats: computeStats([]) }, 201);
  }

  // Task-scoped routes: /api/workspace/tasks/:id[/files|/run]
  const m = path.match(/^\/api\/workspace\/tasks\/([0-9a-f-]{36})(?:\/(files|run))?$/);
  if (!m) return json({ error: "not_found" }, 404);
  const taskId = m[1];
  const sub = m[2] || "";

  const task = await env.DB.prepare(
    `SELECT id, userId, title, pair, effort, status, repo, createdAt, updatedAt
     FROM workspace_task WHERE id = ? AND userId = ?`,
  ).bind(taskId, userId).first<{
    id: string; userId: string; title: string; pair: string; effort: string; status: string; repo: string | null; createdAt: string; updatedAt: string;
  }>();
  if (!task) return json({ error: "not_found" }, 404);

  // GET /api/workspace/tasks/:id
  if (!sub && req.method === "GET") {
    const [filesRes, msgsRes] = await Promise.all([
      env.DB.prepare(`SELECT id, path, content, originalContent, updatedAt FROM workspace_file WHERE taskId = ? ORDER BY path ASC`).bind(taskId).all(),
      env.DB.prepare(`SELECT id, kind, role, model, reason, content, metaJson, createdAt FROM workspace_message WHERE taskId = ? ORDER BY createdAt ASC`).bind(taskId).all(),
    ]);
    const msgs = msgsRes.results as Array<{ id: string; kind: string; role: string | null; model: string | null; reason: string | null; content: string; metaJson: string | null; createdAt: string }>;
    return json({ task, files: filesRes.results, messages: msgs, stats: computeStats(msgs) });
  }

  // PATCH /api/workspace/tasks/:id
  if (!sub && req.method === "PATCH") {
    const body = await readJson(req);
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : task.title;
    const pair = typeof body.pair === "string" && body.pair.trim() ? body.pair.trim() : task.pair;
    const effort = typeof body.effort === "string" && EFFORTS.has(body.effort.toLowerCase()) ? body.effort.toLowerCase() : task.effort;
    const t = now();
    await env.DB.prepare(`UPDATE workspace_task SET title = ?, pair = ?, effort = ?, updatedAt = ? WHERE id = ? AND userId = ?`)
      .bind(title, pair, effort, t, taskId, userId).run();
    return json({ ok: true, task: { ...task, title, pair, effort, updatedAt: t } });
  }

  // DELETE /api/workspace/tasks/:id
  if (!sub && req.method === "DELETE") {
    await env.DB.prepare(`DELETE FROM workspace_task WHERE id = ? AND userId = ?`).bind(taskId, userId).run();
    return json({ ok: true });
  }

  // PUT /api/workspace/tasks/:id/files
  if (sub === "files" && req.method === "PUT") {
    const body = await readJson(req);
    const filePath = sanitizePath(String(body.path || ""));
    if (!filePath) return json({ error: "bad_path", message: "Enter a valid relative file path." }, 400);
    const content = typeof body.content === "string" ? body.content : "";
    const t = now();
    const existing = await env.DB.prepare(`SELECT id FROM workspace_file WHERE taskId = ? AND path = ?`).bind(taskId, filePath).first();
    if (existing) {
      await env.DB.prepare(`UPDATE workspace_file SET content = ?, updatedAt = ? WHERE taskId = ? AND path = ?`)
        .bind(content, t, taskId, filePath).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO workspace_file (id, taskId, path, content, originalContent, updatedAt) VALUES (?, ?, ?, ?, '', ?)`,
      ).bind(crypto.randomUUID(), taskId, filePath, content, t).run();
    }
    await env.DB.prepare(`UPDATE workspace_task SET updatedAt = ? WHERE id = ?`).bind(t, taskId).run();
    const filesRes = await env.DB.prepare(`SELECT id, path, content, originalContent, updatedAt FROM workspace_file WHERE taskId = ? ORDER BY path ASC`).bind(taskId).all();
    return json({ ok: true, files: filesRes.results });
  }

  // DELETE /api/workspace/tasks/:id/files?path=...
  if (sub === "files" && req.method === "DELETE") {
    const filePath = sanitizePath(url.searchParams.get("path") || "");
    if (!filePath) return json({ error: "bad_path" }, 400);
    await env.DB.prepare(`DELETE FROM workspace_file WHERE taskId = ? AND path = ?`).bind(taskId, filePath).run();
    const filesRes = await env.DB.prepare(`SELECT id, path, content, originalContent, updatedAt FROM workspace_file WHERE taskId = ? ORDER BY path ASC`).bind(taskId).all();
    return json({ ok: true, files: filesRes.results });
  }

  // POST /api/workspace/tasks/:id/run — Lead + Sidekick agent loop.
  // Streams NDJSON events when the client sends `accept: application/x-ndjson`; otherwise returns one JSON body.
  if (sub === "run" && req.method === "POST") {
    const body = await readJson(req);
    const prompt = String(body.prompt || "").trim();
    if (!prompt) return json({ error: "empty_prompt", message: "Write a message for the agent." }, 400);

    const activePairId = typeof body.pair === "string" && body.pair.trim() ? body.pair.trim() : task.pair;
    const activeEffort = typeof body.effort === "string" && EFFORTS.has(body.effort.toLowerCase()) ? body.effort.toLowerCase() : task.effort;
    const pair = await resolvePairForUser(env, userId, activePairId);
    if (!pair) return json({ error: "bad_pair", message: `Unknown pair: ${activePairId}` }, 400);

    const isFreePair = pair.id === "albireo/free" || pair.id.startsWith("albireo/free-");
    const keyRes = await resolveUserOpenRouterKey(env, userId, isFreePair);
    if (!keyRes.key) return json({ error: "no_key", message: keyRes.error }, keyRes.status || 402);
    const openRouterKey = keyRes.key;
    const allowanceEur = keyRes.platform && !isFreePair ? PLAN_ALLOWANCE_EUR[keyRes.plan || ""] : undefined;
    const eurUsd = Number(env.EUR_USD) || 1.16;

    const wantsStream = (req.headers.get("accept") || "").includes("application/x-ndjson");
    let aborted = false;
    const enc = new TextEncoder();
    const ts = new TransformStream<Uint8Array, Uint8Array>();
    const writer = ts.writable.getWriter();
    const emit = async (ev: Record<string, unknown>) => {
      if (!wantsStream || aborted) return;
      try { await writer.write(enc.encode(JSON.stringify(ev) + "\n")); } catch { aborted = true; }
    };

    const insertMsg = async (kind: string, role: string | null, model: string | null, reason: string | null, content: string, meta: Record<string, unknown> | null) => {
      const row = { id: crypto.randomUUID(), kind, role, model, reason, content, metaJson: meta ? JSON.stringify(meta) : null, createdAt: now() };
      await env.DB.prepare(
        `INSERT INTO workspace_message (id, taskId, kind, role, model, reason, content, metaJson, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(row.id, taskId, kind, role, model, reason, content, row.metaJson, row.createdAt).run();
      return row;
    };

    const runLoop = async () => {
      const t0 = now();
      await env.DB.prepare(`UPDATE workspace_task SET pair = ?, effort = ?, status = 'running', updatedAt = ? WHERE id = ?`)
        .bind(activePairId, activeEffort, t0, taskId).run();

      // History must be read before the new prompt is stored, so it is not sent twice.
      const histRes = await env.DB.prepare(
        `SELECT kind, content, metaJson FROM workspace_message WHERE taskId = ? ORDER BY createdAt ASC`,
      ).bind(taskId).all();
      const userMsg = await insertMsg("user", null, null, null, prompt, null);
      await emit({ type: "message", message: userMsg });

      const filesRes = await env.DB.prepare(
        `SELECT path, content, originalContent FROM workspace_file WHERE taskId = ? ORDER BY path ASC`,
      ).bind(taskId).all();
      const fileMap = new Map<string, { content: string; originalContent: string }>();
      for (const r of filesRes.results as Array<{ path: string; content: string; originalContent: string }>) {
        fileMap.set(r.path, { content: r.content, originalContent: r.originalContent });
      }

      const systemPrompt = [
        "You are an expert coding agent working inside the Albireo cloud workspace.",
        task.repo ? `The workspace holds files imported from the GitHub repository ${task.repo}.` : "",
        `Workspace files: ${fileMap.size ? [...fileMap.keys()].join(", ") : "(empty workspace)"}.`,
        "Use the tools to inspect and change files: list_files, read_file, search_files, edit_file (small exact replacements), write_file (whole files), delete_file.",
        "Read files before editing them. Prefer edit_file for targeted changes. Before each batch of tool calls, say in one short sentence what you are about to do.",
        "Finish with a concise summary of what changed and anything the user should check.",
      ].filter(Boolean).join("\n");

      const llmMessages: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
      for (const h of histRes.results as Array<{ kind: string; content: string; metaJson: string | null }>) {
        if (h.kind === "user") llmMessages.push({ role: "user", content: h.content });
        else if (h.kind === "assistant" && h.content && !(h.metaJson || "").includes('"interim":true')) {
          llmMessages.push({ role: "assistant", content: h.content });
        }
      }
      llmMessages.push({ role: "user", content: prompt });

      let finalError: string | null = null;
      let finished = false;
      let stopNote: string | null = null;
      let spentUsd = allowanceEur !== undefined ? await monthSpendUsd(env, userId) : 0;
      let lastCallsSig = "";
      let repeats = 0;

      for (let step = 0; !aborted; step++) {
        if (allowanceEur !== undefined && spentUsd >= allowanceEur * eurUsd) {
          stopNote = `Paused: this month's €${allowanceEur} Workspace allowance is used up. Save your own OpenRouter key on the account page, or add credits, to keep going.`;
          break;
        }
        trimOldToolOutput(llmMessages);
        const decision = decideRoute(llmMessages, pair, activeEffort as "low" | "medium" | "high");
        let chosenRole = decision.role;
        let chosenModel = decision.model;
        let chosenReason: string = decision.reason;
        await emit({ type: "step", step, role: chosenRole, model: chosenModel, reason: chosenReason });

        const callUpstream = async (modelId: string) => {
          const started = Date.now();
          const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${openRouterKey}`,
              "http-referer": env.BETTER_AUTH_URL,
              "x-title": "Albireo Workspace",
            },
            body: JSON.stringify({ model: modelId, messages: llmMessages, tools: WORKSPACE_TOOLS, tool_choice: "auto", max_tokens: 8192 }),
          });
          const raw = await res.text();
          return { res, raw, ms: Date.now() - started };
        };

        let attempt = await callUpstream(chosenModel);
        if (chosenRole === "sidekick") {
          const failReason = sidekickFailure(attempt.res.status, attempt.raw);
          if (failReason) {
            chosenRole = "lead";
            chosenModel = pair.lead;
            chosenReason = `fallback:${failReason}`;
            await emit({ type: "step", step, role: chosenRole, model: chosenModel, reason: chosenReason });
            attempt = await callUpstream(chosenModel);
          }
        }

        if (!attempt.res.ok) {
          let msg = `Upstream error (${attempt.res.status})`;
          try {
            const parsedErr = JSON.parse(attempt.raw) as { error?: { message?: string } };
            if (parsedErr.error?.message) msg = parsedErr.error.message;
          } catch { /* raw text */ }
          finalError = msg;
          break;
        }

        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(attempt.raw) as Record<string, unknown>; } catch { finalError = "Invalid JSON response from upstream model."; break; }

        const usage = (parsed.usage || {}) as Record<string, unknown>;
        const promptTokens = Number(usage.prompt_tokens || 0);
        const completionTokens = Number(usage.completion_tokens || 0);
        const cachedTokens = Number((usage.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens || 0);
        const costUsd = typeof usage.cost === "number" ? usage.cost : estimateCostUsd(chosenModel, promptTokens, completionTokens);
        spentUsd += costUsd;
        const turnMeta = { turnCounted: true, promptTokens, completionTokens, cachedTokens, costUsd, latencyMs: attempt.ms };

        ctx.waitUntil(
          env.DB.prepare(
            `INSERT INTO usage_log (id, userId, keyId, pair, role, model, reason, promptTokens, completionTokens, status, createdAt, costUsd, latencyMs, cachedTokens)
             VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 200, ?, ?, ?, ?)`,
          ).bind(crypto.randomUUID(), userId, pair.id, chosenRole, chosenModel, chosenReason, promptTokens, completionTokens, now(), costUsd, attempt.ms, cachedTokens).run(),
        );

        const choice = Array.isArray(parsed.choices) ? (parsed.choices[0] as Record<string, unknown>) : null;
        const msgObj = (choice?.message || {}) as Record<string, unknown>;
        const assistantText = typeof msgObj.content === "string" ? msgObj.content.trim() : "";
        const toolCalls = Array.isArray(msgObj.tool_calls) ? (msgObj.tool_calls as Array<Record<string, unknown>>) : [];

        if (!toolCalls.length) {
          const finalMsg = await insertMsg("assistant", chosenRole, chosenModel, chosenReason, assistantText || "(no response)", turnMeta);
          await emit({ type: "message", message: finalMsg });
          finished = true;
          break;
        }

        const callsSig = JSON.stringify(toolCalls.map((tc) => (tc.function as Record<string, unknown> | undefined) || {}));
        repeats = callsSig === lastCallsSig ? repeats + 1 : 1;
        lastCallsSig = callsSig;
        if (repeats >= STUCK_REPEATS) {
          stopNote = `Stopped: the agent made the same tool calls ${STUCK_REPEATS} times in a row without progress. Send a hint or “continue” to try again.`;
          break;
        }
        llmMessages.push({ role: "assistant", content: assistantText || null, tool_calls: toolCalls });
        let metaPending: Record<string, unknown> | null = turnMeta;
        if (assistantText) {
          const note = await insertMsg("assistant", chosenRole, chosenModel, chosenReason, assistantText, { ...turnMeta, interim: true });
          metaPending = null;
          await emit({ type: "message", message: note });
        }

        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          const tcId = String(tc.id || `call_${step}_${i}`);
          const fn = (tc.function || {}) as Record<string, unknown>;
          const fnName = String(fn.name || "");
          let args: Record<string, unknown> = {};
          try { args = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : (fn.arguments as Record<string, unknown>) || {}; } catch { args = {}; }

          let toolOutput = "";
          let summary = "";
          let ok = true;
          let diff: { added: number; removed: number } | undefined;
          let targetPath: string | undefined;
          let changed: { path: string; content: string | null; originalContent: string } | undefined;

          const writeTo = async (p: string, content: string) => {
            const prev = fileMap.get(p);
            diff = diffStat(prev?.content || "", content);
            const t = now();
            if (prev) {
              fileMap.set(p, { content, originalContent: prev.originalContent });
              await env.DB.prepare(`UPDATE workspace_file SET content = ?, updatedAt = ? WHERE taskId = ? AND path = ?`).bind(content, t, taskId, p).run();
            } else {
              fileMap.set(p, { content, originalContent: "" });
              await env.DB.prepare(`INSERT INTO workspace_file (id, taskId, path, content, originalContent, updatedAt) VALUES (?, ?, ?, ?, '', ?)`)
                .bind(crypto.randomUUID(), taskId, p, content, t).run();
            }
            changed = { path: p, content, originalContent: fileMap.get(p)!.originalContent };
            return Boolean(prev);
          };

          if (fnName === "list_files") {
            const list = [...fileMap.keys()];
            toolOutput = list.length ? list.join("\n") : "(no files)";
            summary = `Listed ${list.length} file${list.length === 1 ? "" : "s"}`;
          } else if (fnName === "read_file") {
            const p = sanitizePath(String(args.path || ""));
            targetPath = p || String(args.path || "");
            const f = p ? fileMap.get(p) : undefined;
            if (!f) { ok = false; toolOutput = `Error: file not found: ${targetPath}`; summary = `Read ${targetPath}`; }
            else { toolOutput = f.content; summary = `Read ${p}`; }
          } else if (fnName === "write_file") {
            const p = sanitizePath(String(args.path || ""));
            const content = typeof args.content === "string" ? args.content : "";
            if (!p) { ok = false; toolOutput = "Error: invalid file path"; summary = "Write failed: invalid path"; }
            else {
              targetPath = p;
              const existed = await writeTo(p, content);
              summary = `${existed ? "Edited" : "Created"} ${p}`;
              toolOutput = `OK: wrote ${p} (+${diff!.added} / -${diff!.removed} lines)`;
            }
          } else if (fnName === "edit_file") {
            const p = sanitizePath(String(args.path || ""));
            targetPath = p || String(args.path || "");
            const f = p ? fileMap.get(p) : undefined;
            const oldStr = typeof args.old_str === "string" ? args.old_str : "";
            const newStr = typeof args.new_str === "string" ? args.new_str : "";
            const count = f && oldStr ? f.content.split(oldStr).length - 1 : 0;
            if (!f || !p) { ok = false; toolOutput = `Error: file not found: ${targetPath}`; summary = `Edit ${targetPath}`; }
            else if (count !== 1) {
              ok = false;
              toolOutput = count === 0 ? "Error: old_str not found in file. Read the file and copy the text exactly." : `Error: old_str occurs ${count} times; include more context so it is unique.`;
              summary = `Edit ${p}`;
            } else {
              await writeTo(p, f.content.replace(oldStr, () => newStr));
              summary = `Edited ${p}`;
              toolOutput = `OK: edited ${p} (+${diff!.added} / -${diff!.removed} lines)`;
            }
          } else if (fnName === "delete_file") {
            const p = sanitizePath(String(args.path || ""));
            targetPath = p || String(args.path || "");
            if (p && fileMap.has(p)) {
              const prev = fileMap.get(p)!;
              fileMap.delete(p);
              await env.DB.prepare(`DELETE FROM workspace_file WHERE taskId = ? AND path = ?`).bind(taskId, p).run();
              changed = { path: p, content: null, originalContent: prev.originalContent };
              toolOutput = `OK: deleted ${p}`;
              summary = `Deleted ${p}`;
            } else { ok = false; toolOutput = "Error: file not found"; summary = `Delete ${targetPath}`; }
          } else if (fnName === "search_files") {
            const q = String(args.query || "").toLowerCase();
            const hits: string[] = [];
            for (const [p, f] of fileMap) {
              f.content.split("\n").forEach((line, idx) => {
                if (q && line.toLowerCase().includes(q) && hits.length < 60) hits.push(`${p}:${idx + 1}: ${line.trim()}`);
              });
            }
            toolOutput = hits.length ? hits.join("\n") : "No matches.";
            summary = `Searched “${String(args.query || "")}” · ${hits.length} hit${hits.length === 1 ? "" : "s"}`;
          } else {
            ok = false;
            toolOutput = `Unknown tool: ${fnName}`;
            summary = `Unknown tool ${fnName}`;
          }

          const meta: Record<string, unknown> = { tool: fnName, path: targetPath, diff, ok, ...(metaPending || {}) };
          metaPending = null;
          const toolMsg = await insertMsg("tool", chosenRole, chosenModel, chosenReason, summary, meta);
          await emit({ type: "message", message: toolMsg, file: changed });
          llmMessages.push({ role: "tool", tool_call_id: tcId, content: toolOutput });
        }
      }

      if (!finished && !finalError && stopNote) {
        const note = await insertMsg("assistant", "lead", pair.lead, "paused", stopNote, null);
        await emit({ type: "message", message: note });
      }
      if (finalError) {
        const errMsg = await insertMsg("error", null, null, null, finalError, null);
        await emit({ type: "message", message: errMsg });
      }

      const doneAt = now();
      await env.DB.prepare(`UPDATE workspace_task SET status = 'idle', updatedAt = ? WHERE id = ?`).bind(doneAt, taskId).run();
      const [updatedFiles, updatedMsgs] = await Promise.all([
        env.DB.prepare(`SELECT id, path, content, originalContent, updatedAt FROM workspace_file WHERE taskId = ? ORDER BY path ASC`).bind(taskId).all(),
        env.DB.prepare(`SELECT id, kind, role, model, reason, content, metaJson, createdAt FROM workspace_message WHERE taskId = ? ORDER BY createdAt ASC`).bind(taskId).all(),
      ]);
      const msgs = updatedMsgs.results as Array<{ id: string; kind: string; role: string | null; model: string | null; reason: string | null; content: string; metaJson: string | null; createdAt: string }>;
      return {
        error: finalError,
        payload: {
          task: { ...task, pair: activePairId, effort: activeEffort, status: "idle", updatedAt: doneAt },
          files: updatedFiles.results,
          messages: msgs,
          stats: computeStats(msgs),
        },
      };
    };

    if (!wantsStream) {
      const out = await runLoop();
      return out.error
        ? json({ error: "agent_error", message: out.error, ...out.payload }, 502)
        : json({ ok: true, ...out.payload });
    }

    ctx.waitUntil((async () => {
      try {
        const out = await runLoop();
        await emit({ type: "done", ok: !out.error, message: out.error, ...out.payload });
      } catch (e) {
        await env.DB.prepare(`UPDATE workspace_task SET status = 'idle' WHERE id = ?`).bind(taskId).run().catch(() => {});
        await emit({ type: "done", ok: false, message: e instanceof Error ? e.message : "Agent run failed." });
      } finally {
        try { await writer.close(); } catch { /* client gone */ }
      }
    })());

    return new Response(ts.readable, {
      headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
    });
  }

  return json({ error: "not_found" }, 404);
}
