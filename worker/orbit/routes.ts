import {
  getVmByAgentToken,
  getVmForUser,
  hasOrbitEntitlement,
  incrementOrbitExa,
  randomToken,
  saveVmStatus,
  sha256Hex,
  usageShape,
} from "./db";
import { invalidateAuthCacheForUser } from "../gateway";
import { providerForEnv, providerForVm, type ProviderEnv } from "./providers";
import {
  ORBIT_HARNESSES,
  ORBIT_REGIONS,
  isoNow,
  orbitModels,
  vmToPublic,
  type Harness,
  type OrbitVmRow,
  type Region,
} from "./types";

export interface OrbitEnv extends ProviderEnv {
  DB: D1Database;
  BETTER_AUTH_URL: string;
  ORBIT_DEV_OPEN?: string;
  ORBIT_TUNNEL?: DurableObjectNamespace;
}

export interface OrbitSession {
  user: { id: string };
}

export type GetOrbitSession = (headers: Headers) => Promise<OrbitSession | null>;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function sameOrigin(req: Request, env: OrbitEnv): boolean {
  const origin = req.headers.get("origin");
  return !origin || origin === env.BETTER_AUTH_URL || origin === new URL(req.url).origin;
}

function validHarness(value: unknown): value is Harness {
  return typeof value === "string" && ORBIT_HARNESSES.has(value as Harness);
}

function validRegion(value: unknown): value is Region {
  return typeof value === "string" && ORBIT_REGIONS.has(value as Region);
}

function provisionalHostname(region: Region, vmId: string): string {
  return `orbit-${region}-${vmId.replace(/-/g, "").slice(0, 8)}.vm`;
}

async function syncVmStatus(env: OrbitEnv, row: OrbitVmRow): Promise<OrbitVmRow> {
  try {
    const next = await providerForVm(row, env).status(row);
    if (next === row.status) return row;
    const t = isoNow();
    await saveVmStatus(env.DB, row.id, next, t);
    return { ...row, status: next, updatedAt: t };
  } catch (err) {
    console.error("orbit vm status sync failed", err);
    return row;
  }
}

function tunnelStub(env: OrbitEnv, vmId: string): DurableObjectStub {
  if (!env.ORBIT_TUNNEL) throw new Error("ORBIT_TUNNEL binding is not configured");
  const ns = env.ORBIT_TUNNEL as DurableObjectNamespace & { getByName?: (name: string) => DurableObjectStub };
  return typeof ns.getByName === "function" ? ns.getByName(vmId) : ns.get(ns.idFromName(vmId));
}


async function disconnectTunnel(env: OrbitEnv, vmId: string, reason: string): Promise<void> {
  if (!env.ORBIT_TUNNEL) return;
  try {
    await tunnelStub(env, vmId).fetch(`https://orbit-tunnel.internal/internal/disconnect?reason=${encodeURIComponent(reason)}`, { method: "POST" });
  } catch (err) {
    console.error("orbit tunnel disconnect failed", err);
  }
}

function forwardToTunnel(req: Request, env: OrbitEnv, vm: OrbitVmRow, role: "browser" | "agent"): Promise<Response> {
  const url = new URL(req.url);
  url.searchParams.set("vmId", vm.id);
  url.searchParams.set("role", role);
  url.searchParams.set("harness", vm.harness);
  return tunnelStub(env, vm.id).fetch(new Request(url.toString(), req));
}

function isWebSocketUpgrade(req: Request): boolean {
  return (req.headers.get("upgrade") || "").toLowerCase() === "websocket";
}

async function requireSession(
  req: Request,
  env: OrbitEnv,
  getSession: GetOrbitSession,
): Promise<{ session: OrbitSession } | { response: Response }> {
  const session = await getSession(req.headers);
  if (!session) return { response: json({ error: "unauthorized" }, 401) };
  if (!(await hasOrbitEntitlement(env, session.user.id))) return { response: json({ error: "not_entitled" }, 403) };
  if ((req.method !== "GET" || isWebSocketUpgrade(req)) && !sameOrigin(req, env)) {
    return { response: json({ error: "bad_origin" }, 403) };
  }
  return { session };
}

async function handleBrowserTunnel(req: Request, env: OrbitEnv, userId: string): Promise<Response> {
  if (req.method !== "GET") return json({ error: "method" }, 405);
  if (!isWebSocketUpgrade(req)) return json({ error: "websocket_required" }, 426);
  const vm = await getVmForUser(env.DB, userId);
  if (!vm) return json({ error: "none" }, 404);
  return forwardToTunnel(req, env, vm, "browser");
}

async function agentFromRequest(req: Request, env: OrbitEnv): Promise<OrbitVmRow | null> {
  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return null;
  return getVmByAgentToken(env.DB, auth.slice(7).trim());
}

async function handleAgentTunnel(req: Request, env: OrbitEnv): Promise<Response> {
  if (req.method !== "GET") return json({ error: "method" }, 405);
  if (!isWebSocketUpgrade(req)) return json({ error: "websocket_required" }, 426);
  const vm = await agentFromRequest(req, env);
  if (!vm) return json({ error: "unauthorized" }, 401);
  if (!(await hasOrbitEntitlement(env, vm.userId))) return json({ error: "not_entitled" }, 403);
  return forwardToTunnel(req, env, vm, "agent");
}

async function handleExaUsage(req: Request, env: OrbitEnv): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const vm = await agentFromRequest(req, env);
  if (!vm) return json({ error: "unauthorized" }, 401);
  if (!(await hasOrbitEntitlement(env, vm.userId))) return json({ error: "not_entitled" }, 403);
  const body = await readJson(req);
  const rawSearches = body.searches ?? 0;
  const rawCrawls = body.crawls ?? 0;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 10_000;
  if (!valid(rawSearches) || !valid(rawCrawls) || (rawSearches === 0 && rawCrawls === 0)) return json({ error: "usage" }, 400);
  await incrementOrbitExa(env.DB, vm.userId, rawSearches, rawCrawls);
  return json({ ok: true });
}

async function createVm(req: Request, env: OrbitEnv, userId: string): Promise<Response> {
  const body = await readJson(req);
  if (!validHarness(body.harness)) return json({ error: "harness" }, 400);
  if (!validRegion(body.region)) return json({ error: "region" }, 400);
  const existing = await getVmForUser(env.DB, userId);
  if (existing && existing.status !== "error") return json({ error: "exists" }, 409);
  if (existing?.status === "error") {
    try {
      if (existing.providerRef) await providerForVm(existing, env).destroy(existing);
    } catch (err) {
      return json({ error: "provider_cleanup_failed", message: err instanceof Error ? err.message : "provider_cleanup_failed" }, 502);
    }
    const cleanupAt = isoNow();
    await env.DB.prepare(`UPDATE api_key SET revokedAt = ? WHERE vmId = ? AND revokedAt IS NULL`).bind(cleanupAt, existing.id).run();
    await env.DB.prepare(`DELETE FROM orbit_vm WHERE id = ?`).bind(existing.id).run();
    invalidateAuthCacheForUser(userId);
    await disconnectTunnel(env, existing.id, "replacing failed vm");
  }

  let provider;
  try {
    provider = providerForEnv(env);
  } catch (err) {
    return json({ error: "provider", message: err instanceof Error ? err.message : "Unknown provider" }, 500);
  }

  const vmId = crypto.randomUUID();
  const agentToken = randomToken("orb_agent_");
  const gatewayKey = randomToken("alb_vm_");
  const t = isoNow();
  let row: OrbitVmRow = {
    id: vmId,
    userId,
    status: "provisioning",
    harness: body.harness,
    region: body.region,
    hostname: provisionalHostname(body.region, vmId),
    provider: provider.name,
    providerRef: null,
    agentTokenHash: await sha256Hex(agentToken),
    connectedAt: null,
    createdAt: t,
    updatedAt: t,
  };

  await env.DB.prepare(
    `INSERT INTO orbit_vm (id, userId, status, harness, region, hostname, provider, providerRef, agentTokenHash, connectedAt, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).bind(row.id, row.userId, row.status, row.harness, row.region, row.hostname, row.provider, null, row.agentTokenHash, t, t).run();
  await env.DB.prepare(
    `INSERT INTO api_key (id, userId, name, prefix, hash, createdAt, vmId) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(crypto.randomUUID(), userId, "Orbit VM", gatewayKey.slice(0, 12), await sha256Hex(gatewayKey), t, vmId).run();

  try {
    const created = await provider.create({
      vmId,
      userId,
      harness: row.harness,
      region: row.region,
      agentToken,
      gatewayKey,
      controlPlaneUrl: env.BETTER_AUTH_URL,
    });
    row = { ...row, providerRef: created.providerRef, hostname: created.hostname, status: created.status, updatedAt: isoNow() };
    await env.DB.prepare(`UPDATE orbit_vm SET providerRef = ?, hostname = ?, status = ?, updatedAt = ? WHERE id = ?`)
      .bind(row.providerRef, row.hostname, row.status, row.updatedAt, row.id).run();
  } catch (err) {
    const message = err instanceof Error ? err.message : "provider_create_failed";
    const failedAt = isoNow();
    await saveVmStatus(env.DB, vmId, "error", failedAt).catch(() => {});
    await env.DB.prepare(`UPDATE api_key SET revokedAt = ? WHERE vmId = ? AND revokedAt IS NULL`).bind(failedAt, vmId).run().catch(() => {});
    row = { ...row, status: "error" };
    return json({ error: "provider_create_failed", message }, 502);
  }

  return json(vmToPublic(row), 201);
}

async function handleVmAction(req: Request, env: OrbitEnv, row: OrbitVmRow): Promise<Response> {
  const body = await readJson(req);
  const action = String(body.action || "");
  if (!["restart", "stop", "start", "snapshot", "export"].includes(action)) return json({ error: "action" }, 400);
  const provider = providerForVm(row, env);
  if (action === "snapshot" || action === "export") {
    await provider.snapshot(row);
    return json({ ok: true });
  }
  const status = action === "start" ? await provider.start(row) : action === "stop" ? await provider.stop(row) : await provider.restart(row);
  await saveVmStatus(env.DB, row.id, status);
  return json({ ok: true });
}

async function handleSessionVmRoutes(req: Request, env: OrbitEnv, url: URL, userId: string): Promise<Response> {
  const path = url.pathname;

  if (path === "/api/orbit/vm") {
    if (req.method === "GET") {
      const row = await getVmForUser(env.DB, userId);
      if (!row) return json({ error: "none" }, 404);
      return json(vmToPublic(await syncVmStatus(env, row)));
    }
    if (req.method === "POST") return createVm(req, env, userId);
    if (req.method === "PATCH") {
      const row = await getVmForUser(env.DB, userId);
      if (!row) return json({ error: "none" }, 404);
      const body = await readJson(req);
      if (body.harness !== undefined && !validHarness(body.harness)) return json({ error: "harness" }, 400);
      if (body.harness !== undefined) {
        const t = isoNow();
        await env.DB.prepare(`UPDATE orbit_vm SET harness = ?, updatedAt = ? WHERE id = ?`).bind(body.harness, t, row.id).run();
        row.harness = body.harness;
        row.updatedAt = t;
      }
      return json(vmToPublic(await syncVmStatus(env, row)));
    }
    if (req.method === "DELETE") {
      const row = await getVmForUser(env.DB, userId);
      if (!row) return json({ error: "none" }, 404);
      await providerForVm(row, env).destroy(row);
      const t = isoNow();
      await env.DB.prepare(`UPDATE api_key SET revokedAt = ? WHERE vmId = ? AND revokedAt IS NULL`).bind(t, row.id).run();
      await env.DB.prepare(`DELETE FROM orbit_vm WHERE id = ?`).bind(row.id).run();
      invalidateAuthCacheForUser(userId);
      await disconnectTunnel(env, row.id, "vm deleted");
      return json({ ok: true });
    }
    return json({ error: "method" }, 405);
  }

  if (path === "/api/orbit/vm/actions" && req.method === "POST") {
    const row = await getVmForUser(env.DB, userId);
    if (!row) return json({ error: "none" }, 404);
    return handleVmAction(req, env, row);
  }

  if (path === "/api/orbit/vm/token" && req.method === "POST") {
    const row = await getVmForUser(env.DB, userId);
    if (!row) return json({ error: "none" }, 404);
    const token = randomToken("orb_agent_");
    await env.DB.prepare(`UPDATE orbit_vm SET agentTokenHash = ?, updatedAt = ? WHERE id = ?`)
      .bind(await sha256Hex(token), isoNow(), row.id).run();
    await disconnectTunnel(env, row.id, "agent token rotated");
    return json({ token });
  }

  return json({ error: "not_found" }, 404);
}

export async function handleOrbitApi(
  req: Request,
  env: OrbitEnv,
  ctx: ExecutionContext,
  url: URL,
  getSession: GetOrbitSession,
): Promise<Response> {
  if (url.pathname === "/api/orbit/agent") return handleAgentTunnel(req, env);
  if (url.pathname === "/api/orbit/usage/exa") return handleExaUsage(req, env);

  const auth = await requireSession(req, env, getSession);
  if ("response" in auth) return auth.response;

  if (url.pathname === "/api/orbit/tunnel") return handleBrowserTunnel(req, env, auth.session.user.id);
  if (url.pathname === "/api/orbit/usage" && req.method === "GET") return json(await usageShape(env.DB, auth.session.user.id));
  if (url.pathname === "/api/orbit/models" && req.method === "GET") return json({ models: orbitModels() });
  if (url.pathname === "/api/orbit/vm" || url.pathname === "/api/orbit/vm/actions" || url.pathname === "/api/orbit/vm/token") {
    return handleSessionVmRoutes(req, env, url, auth.session.user.id);
  }
  return json({ error: "not_found" }, 404);
}
