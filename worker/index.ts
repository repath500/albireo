// Albireo Worker: static site from ./public, /api for auth & account data, and /v1 for the Fusion Gateway.
import { betterAuth } from "better-auth";
import { checkSkyGuardrails, DIALS, EFFORTS, SKY_CATALOG, SKY_MODELS, SOURCES } from "./catalog";
import { handleGateway, invalidateAuthCacheForUser, runAccountTest } from "./gateway";
import { isAdmin, opsTelemetry, usageCalls, usageSummary } from "./usage-api";
import { handleOrbitApi, type OrbitEnv } from "./orbit/routes";
export { OrbitTunnel } from "./orbit/tunnel-do";
export { WorkspaceSession } from "./workspace/session-do";
import { handleWorkspace } from "./workspace";

interface Env extends OrbitEnv {
  ASSETS: Fetcher;
  BETTER_AUTH_SECRET: string;
  ENCRYPTION_KEY: string; // base64, 32 bytes
  OPENROUTER_API_KEY?: string;
  ADMIN_EMAILS?: string; // comma-separated; gates /api/ops/* (verified emails only)
  ADMIN_USER_IDS?: string; // comma-separated user ids; gates /api/ops/* (preferred)
  EUR_USD?: string; // ops margin conversion for published EUR rates (default in telemetry.ts)
  TELEMETRY_BASELINES?: string; // JSON {pairId: modelId} baseline overrides
  WORKSPACE_SESSION?: DurableObjectNamespace; // durable Workspace runs (worker/workspace/session-do.ts)
  E2B_API_KEY?: string; // platform E2B key for managed microVMs (users can also save their own)
  EXA_API_KEY?: string; // optional Chat Mode web search (Exa); users can also save an "exa" key
  BRAVE_API_KEY?: string; // optional Chat Mode web search (Brave)
}

const PLANS = new Set(["starter", "pro", "ultra", "power", "credits", "orbit", "orbit-go", "orbit-max"]);
const PROVIDERS = new Set(["openrouter", "github", "e2b", "daytona", "vm_url", "exa"]);

function makeAuth(env: Env) {
  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    basePath: "/api/auth",
    trustedOrigins: [env.BETTER_AUTH_URL],
    emailAndPassword: { enabled: true, minPasswordLength: 10, autoSignIn: true },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    rateLimit: { enabled: true, window: 60, max: 30 },
  });
}

/* ---------- helpers ---------- */
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const now = () => new Date().toISOString();
const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64url = (buf: Uint8Array) => b64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sha256Hex(text: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function aesKey(env: Env) {
  return crypto.subtle.importKey("raw", unb64(env.ENCRYPTION_KEY), "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encrypt(env: Env, plain: string, aad: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
    await aesKey(env),
    new TextEncoder().encode(plain),
  );
  return { ciphertext: b64(ct), iv: b64(iv) };
}

// Mutating account calls must come from our own pages (cookie auth + Origin check).
function sameOrigin(req: Request, env: Env) {
  const origin = req.headers.get("origin");
  return !origin || origin === env.BETTER_AUTH_URL || origin === new URL(req.url).origin;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/* ---------- account API ---------- */
async function account(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const auth = makeAuth(env);
  const path = url.pathname;

  // Waitlist accepts signed-out visitors too.
  if (path === "/api/waitlist" && req.method === "POST") {
    if (!sameOrigin(req, env)) return json({ error: "bad_origin" }, 403);
    const body = await readJson(req);
    const email = String(body.email || "").trim().toLowerCase();
    const plan = String(body.plan || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json({ error: "email" }, 400);
    if (!PLANS.has(plan)) return json({ error: "plan" }, 400);
    const session = await auth.api.getSession({ headers: req.headers });
    await env.DB.prepare(
      `INSERT OR IGNORE INTO waitlist (id, email, plan, userId, createdAt) VALUES (?, ?, ?, ?, ?)`,
    ).bind(crypto.randomUUID(), email, plan, session?.user.id ?? null, now()).run();
    return json({ ok: true });
  }

  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) return json({ error: "unauthorized" }, 401);
  const userId = session.user.id;
  if (req.method !== "GET" && !sameOrigin(req, env)) return json({ error: "bad_origin" }, 403);

  if (path.startsWith("/api/workspace/")) {
    return handleWorkspace(req, env, ctx, url, userId);
  }

  if (path === "/api/me" && req.method === "GET") {
    const keys = await env.DB.prepare(
      `SELECT id, name, prefix, createdAt, lastUsedAt FROM api_key WHERE userId = ? AND revokedAt IS NULL ORDER BY createdAt DESC`,
    ).bind(userId).all();
    const providers = await env.DB.prepare(
      `SELECT provider, last4, updatedAt FROM provider_key WHERE userId = ?`,
    ).bind(userId).all();
    const waitlist = await env.DB.prepare(`SELECT plan, createdAt FROM waitlist WHERE userId = ?`).bind(userId).all();
    const userPlan = await env.DB.prepare(
      `SELECT plan, comped, note, grantedAt FROM user_plan WHERE userId = ?`,
    ).bind(userId).first<{ plan: string; comped: number; note: string | null; grantedAt: string }>();
    const sky = await env.DB.prepare(
      `SELECT leadModel, sidekickModel, effort, updatedAt FROM custom_pair WHERE userId = ?`,
    ).bind(userId).first();
    const skyPairs = await env.DB.prepare(
      `SELECT id, slug, leadModel, sidekickModel, dial, effort, leadSource, sidekickSource, verified, updatedAt
       FROM sky_pair WHERE userId = ? ORDER BY updatedAt DESC`,
    ).bind(userId).all();
    const usageStats = await env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN role = 'sidekick' THEN 1 ELSE 0 END) AS sidekickCalls,
              SUM(CASE WHEN role = 'lead' THEN 1 ELSE 0 END) AS leadCalls
       FROM usage_log WHERE userId = ?`,
    ).bind(userId).first();
    const recentUsage = await env.DB.prepare(
      `SELECT pair, role, model, reason, status, createdAt FROM usage_log WHERE userId = ? ORDER BY createdAt DESC LIMIT 8`,
    ).bind(userId).all();
    return json({
      user: { id: userId, name: session.user.name, email: session.user.email, createdAt: session.user.createdAt },
      keys: keys.results,
      providerKeys: providers.results,
      waitlist: waitlist.results,
      plan: userPlan
        ? { tier: userPlan.plan, comped: Boolean(userPlan.comped), note: userPlan.note, grantedAt: userPlan.grantedAt }
        : { tier: "free", comped: false, note: null, grantedAt: null },
      sky: sky || { leadModel: "anthropic/claude-sonnet-5.5", sidekickModel: "qwen/qwen4-35b-a3b", effort: "medium" },
      skyPairs: skyPairs.results,
      skyCatalog: SKY_CATALOG.filter((m) => !m.freeOnly),
      skyModels: SKY_MODELS,
      usage: {
        total: Number((usageStats as Record<string, unknown> | null)?.total ?? 0),
        sidekickCalls: Number((usageStats as Record<string, unknown> | null)?.sidekickCalls ?? 0),
        leadCalls: Number((usageStats as Record<string, unknown> | null)?.leadCalls ?? 0),
        recent: recentUsage.results,
      },
    });
  }

  if (path === "/api/usage/summary" && req.method === "GET") {
    return json(await usageSummary(env.DB, userId, url.searchParams.get("range")));
  }
  if (path === "/api/usage/calls" && req.method === "GET") {
    return json(await usageCalls(env.DB, userId, url.searchParams.get("cursor"), url.searchParams.get("limit")));
  }
  if (path === "/api/ops/telemetry" && req.method === "GET") {
    if (!isAdmin(session.user, env.ADMIN_EMAILS, env.ADMIN_USER_IDS)) return json({ error: "forbidden" }, 403);
    return json(await opsTelemetry(env.DB, url.searchParams.get("range"), env.EUR_USD));
  }

  if (path === "/api/sky-pairs" && req.method === "POST") {
    const body = await readJson(req);
    const slug = String(body.slug || "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
    const lead = String(body.leadModel || "").trim();
    const sidekick = String(body.sidekickModel || "").trim();
    const dial = String(body.dial || "balanced").toLowerCase();
    const effort = String(body.effort || "medium").toLowerCase();
    const leadSource = String(body.leadSource || "credits").toLowerCase();
    const sidekickSource = String(body.sidekickSource || "credits").toLowerCase();
    if (!slug || slug.length > 40) return json({ error: "slug", message: "Choose a short name like my-stack." }, 400);
    if (!lead.includes("/") || !sidekick.includes("/")) return json({ error: "model", message: "Pick both a Lead and a Sidekick." }, 400);
    if (!DIALS.has(dial) || !EFFORTS.has(effort) || !SOURCES.has(leadSource) || !SOURCES.has(sidekickSource)) {
      return json({ error: "options", message: "Invalid dial, effort, or source." }, 400);
    }
    const guard = checkSkyGuardrails(lead, sidekick);
    if (!guard.ok) return json({ error: "guardrail", message: guard.error }, 400);
    const t = now();
    await env.DB.prepare(
      `INSERT INTO sky_pair (id, userId, slug, leadModel, sidekickModel, dial, effort, leadSource, sidekickSource, verified, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (userId, slug) DO UPDATE SET
         leadModel = excluded.leadModel, sidekickModel = excluded.sidekickModel,
         dial = excluded.dial, effort = excluded.effort,
         leadSource = excluded.leadSource, sidekickSource = excluded.sidekickSource,
         verified = 0, updatedAt = excluded.updatedAt`,
    ).bind(crypto.randomUUID(), userId, slug, lead, sidekick, dial, effort, leadSource, sidekickSource, t, t).run();
    return json({ ok: true, modelId: `sky/${slug}`, warnings: guard.warnings, verified: false }, 201);
  }

  const skyDel = path.match(/^\/api\/sky-pairs\/([a-z0-9-]{1,40})$/);
  if (skyDel && req.method === "DELETE") {
    await env.DB.prepare(`DELETE FROM sky_pair WHERE userId = ? AND slug = ?`).bind(userId, skyDel[1]).run();
    return json({ ok: true });
  }

  const skyVer = path.match(/^\/api\/sky-pairs\/([a-z0-9-]{1,40})\/verify$/);
  if (skyVer && req.method === "POST") {
    const res = await runAccountTest(env, ctx, userId, `sky/${skyVer[1]}`);
    if (res.ok) {
      await env.DB.prepare(`UPDATE sky_pair SET verified = 1, updatedAt = ? WHERE userId = ? AND slug = ?`)
        .bind(now(), userId, skyVer[1]).run();
    }
    return res;
  }

  if (path === "/api/sky" && req.method === "PUT") {
    const body = await readJson(req);
    const lead = String(body.leadModel || "").trim();
    const sidekick = String(body.sidekickModel || "").trim();
    const effort = String(body.effort || "medium").toLowerCase();
    if (!lead.includes("/") || !sidekick.includes("/") || lead.length > 120 || sidekick.length > 120) {
      return json({ error: "model" }, 400);
    }
    if (!EFFORTS.has(effort)) return json({ error: "effort" }, 400);
    await env.DB.prepare(
      `INSERT INTO custom_pair (userId, leadModel, sidekickModel, effort, updatedAt)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (userId) DO UPDATE SET leadModel = excluded.leadModel,
         sidekickModel = excluded.sidekickModel, effort = excluded.effort, updatedAt = excluded.updatedAt`,
    ).bind(userId, lead, sidekick, effort, now()).run();
    return json({ ok: true, leadModel: lead, sidekickModel: sidekick, effort });
  }

  if (path === "/api/test-gateway" && req.method === "POST") {
    const body = await readJson(req);
    const pair = String(body.pair || "albireo/free");
    return runAccountTest(env, ctx, userId, pair);
  }

  if (path === "/api/keys" && req.method === "POST") {
    const body = await readJson(req);
    const name = String(body.name || "Default").slice(0, 60) || "Default";
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM api_key WHERE userId = ? AND revokedAt IS NULL`)
      .bind(userId).first<{ n: number }>();
    if ((count?.n ?? 0) >= 10) return json({ error: "limit" }, 400);
    const secret = "alb_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO api_key (id, userId, name, prefix, hash, createdAt) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(id, userId, name, secret.slice(0, 12), await sha256Hex(secret), now()).run();
    return json({ id, name, key: secret, prefix: secret.slice(0, 12) }, 201);
  }

  const del = path.match(/^\/api\/keys\/([0-9a-f-]{36})$/);
  if (del && req.method === "DELETE") {
    await env.DB.prepare(`UPDATE api_key SET revokedAt = ? WHERE id = ? AND userId = ? AND revokedAt IS NULL`)
      .bind(now(), del[1], userId).run();
    invalidateAuthCacheForUser(userId);
    return json({ ok: true });
  }

  const pk = path.match(/^\/api\/provider-keys\/([a-z_]+)$/);
  if (pk && PROVIDERS.has(pk[1])) {
    const provider = pk[1];
    if (req.method === "PUT") {
      const body = await readJson(req);
      const key = String(body.key || "").trim();
      const minLen = provider === "vm_url" ? 8 : 12;
      if (key.length < minLen || key.length > 300 || /\s/.test(key)) return json({ error: "key", message: "Enter a valid token or URL." }, 400);
      const { ciphertext, iv } = await encrypt(env, key, `${userId}:${provider}`);
      const t = now();
      await env.DB.prepare(
        `INSERT INTO provider_key (id, userId, provider, ciphertext, iv, last4, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (userId, provider) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv,
           last4 = excluded.last4, updatedAt = excluded.updatedAt`,
      ).bind(crypto.randomUUID(), userId, provider, ciphertext, iv, key.slice(-4), t, t).run();
      invalidateAuthCacheForUser(userId);
      return json({ ok: true, provider, last4: key.slice(-4) });
    }
    if (req.method === "DELETE") {
      await env.DB.prepare(`DELETE FROM provider_key WHERE userId = ? AND provider = ?`).bind(userId, provider).run();
      invalidateAuthCacheForUser(userId);
      return json({ ok: true });
    }
  }

  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/v1/")) {
      try {
        return await handleGateway(req, env, ctx, url);
      } catch (err) {
        console.error("gateway error", err);
        return json({ error: { message: "Gateway error", type: "server_error" } }, 500);
      }
    }
    if (url.pathname.startsWith("/api/orbit/")) {
      try {
        return await handleOrbitApi(req, env, ctx, url, async (headers) => {
          const session = await makeAuth(env).api.getSession({ headers });
          return session ? { user: { id: session.user.id } } : null;
        });
      } catch (err) {
        console.error("orbit api error", err);
        return json({ error: "server" }, 500);
      }
    }
    if (url.pathname.startsWith("/api/auth/")) {
      return makeAuth(env).handler(req);
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return await account(req, env, ctx, url);
      } catch (err) {
        console.error("api error", err);
        return json({ error: "server" }, 500);
      }
    }
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
