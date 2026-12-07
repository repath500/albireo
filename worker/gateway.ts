// Albireo Fusion Gateway: /v1/models, /v1/chat/completions (OpenAI), and /v1/messages (Anthropic / Claude Code).
import { EFFORTS, PAIRS, resolvePairKey } from "./catalog";

export interface GatewayEnv {
  DB: D1Database;
  ENCRYPTION_KEY: string;
  BETTER_AUTH_URL: string;
  OPENROUTER_API_KEY?: string;
}

export interface RouteDecision {
  pairId: string;
  role: "lead" | "sidekick";
  model: string;
  reason: "boundary_lead" | "boundary_sidekick" | "tool_continuation" | "stumble_escalation";
  effort: "low" | "medium" | "high";
}

const json = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });

const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function decryptSecret(
  env: GatewayEnv,
  ciphertextB64: string,
  ivB64: string,
  aad: string,
): Promise<string> {
  const key = await crypto.subtle.importKey("raw", unb64(env.ENCRYPTION_KEY), "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(ivB64), additionalData: new TextEncoder().encode(aad) },
    key,
    unb64(ciphertextB64),
  );
  return new TextDecoder().decode(plain);
}

/* ---------- Boundary & Stumble Fusion Router ---------- */
const ERROR_RE = /(exit code [1-9]|command failed|traceback \(most recent|syntaxerror|typeerror|referenceerror|assertionerror|cannot find module|compilation failed|\bfail(ed)?\b.*test)/i;
const ARCH_RE = /\b(architect|design|plan|security|auth|migration|schema|concurrency|race condition|deadlock|refactor.*across|debug.*why|root cause|review.*diff|optimize.*latency)\b/i;

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function isToolResultMessage(msg: Record<string, unknown>): { isTool: boolean; isError: boolean } {
  if (msg.role === "tool") {
    const txt = extractText(msg.content);
    return { isTool: true, isError: ERROR_RE.test(txt) };
  }
  if (msg.role === "user" && Array.isArray(msg.content)) {
    const toolResults = msg.content.filter(
      (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result",
    ) as Record<string, unknown>[];
    if (toolResults.length > 0) {
      const hasErr = toolResults.some(
        (b) => b.is_error === true || ERROR_RE.test(extractText(b.content)),
      );
      return { isTool: true, isError: hasErr };
    }
  }
  return { isTool: false, isError: false };
}

export function decideRoute(
  messages: unknown[],
  pair: { id: string; lead: string; sidekick: string },
  effort: "low" | "medium" | "high",
  dial: "eco" | "balanced" | "max" = "balanced",
): RouteDecision {
  const list = (Array.isArray(messages) ? messages : []).filter(
    (m): m is Record<string, unknown> => Boolean(m && typeof m === "object"),
  );
  if (list.length === 0) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "boundary_lead", effort };
  }

  const last = list[list.length - 1];
  const lastTool = isToolResultMessage(last);

  // 1. Stumble detection: look across recent 4 turns for tool errors.
  let recentErrors = 0;
  for (const m of list.slice(-4)) {
    const t = isToolResultMessage(m);
    if (t.isError) recentErrors++;
  }
  if (lastTool.isError || recentErrors >= 2) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "stumble_escalation", effort };
  }

  // 2. Mechanical tool continuation: keep 0 ms routing on fast Sidekick.
  if (lastTool.isTool) {
    return { pairId: pair.id, role: "sidekick", model: pair.sidekick, reason: "tool_continuation", effort };
  }

  // 3. New user prompt boundary tuned by Eco / Balanced / Max dial.
  const promptText = extractText(last.content);
  const isFirstTurn = list.filter((m) => m.role === "user").length <= 1;
  const charThreshold = dial === "eco" ? 1400 : dial === "max" ? 300 : 700;
  if (
    (dial === "max" && isFirstTurn) ||
    (dial !== "eco" && ARCH_RE.test(promptText)) ||
    promptText.length > charThreshold ||
    (effort === "high" && isFirstTurn && dial !== "eco")
  ) {
    return { pairId: pair.id, role: "lead", model: pair.lead, reason: "boundary_lead", effort };
  }

  return { pairId: pair.id, role: "sidekick", model: pair.sidekick, reason: "boundary_sidekick", effort };
}

/* ---------- Auth & Pair Resolution ---------- */
function extractApiKey(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const xKey = req.headers.get("x-api-key");
  return xKey ? xKey.trim() : null;
}

async function resolvePairForUser(
  env: GatewayEnv,
  userId: string,
  requestedModel: string,
): Promise<{
  id: string;
  lead: string;
  sidekick: string;
  defaultEffort: "low" | "medium" | "high";
  dial: "eco" | "balanced" | "max";
} | null> {
  const { key, skySlug, inlineSky } = resolvePairKey(requestedModel);
  if (inlineSky) {
    return { id: requestedModel, lead: inlineSky.lead, sidekick: inlineSky.sidekick, defaultEffort: "medium", dial: "balanced" };
  }
  if (key === "sky" && skySlug) {
    const saved = await env.DB.prepare(
      `SELECT leadModel, sidekickModel, dial, effort FROM sky_pair WHERE userId = ? AND slug = ?`,
    ).bind(userId, skySlug).first<{ leadModel: string; sidekickModel: string; dial: string; effort: string }>();
    if (!saved) return null;
    const eff = EFFORTS.has(saved.effort) ? (saved.effort as "low" | "medium" | "high") : "medium";
    const dial = (saved.dial === "eco" || saved.dial === "max" ? saved.dial : "balanced") as "eco" | "balanced" | "max";
    return { id: `sky/${skySlug}`, lead: saved.leadModel, sidekick: saved.sidekickModel, defaultEffort: eff, dial };
  }
  if (key === "sky") {
    const row = await env.DB.prepare(
      `SELECT leadModel, sidekickModel, effort FROM custom_pair WHERE userId = ?`,
    ).bind(userId).first<{ leadModel: string; sidekickModel: string; effort: string }>();
    if (!row) {
      return {
        id: "albireo/sky",
        lead: PAIRS.vega.lead,
        sidekick: PAIRS.vega.sidekick,
        defaultEffort: "medium",
        dial: "balanced",
      };
    }
    const eff = EFFORTS.has(row.effort) ? (row.effort as "low" | "medium" | "high") : "medium";
    return { id: "albireo/sky", lead: row.leadModel, sidekick: row.sidekickModel, defaultEffort: eff, dial: "balanced" };
  }
  const preset = PAIRS[key];
  if (!preset) return null;
  return { id: preset.id, lead: preset.lead, sidekick: preset.sidekick, defaultEffort: "medium", dial: "balanced" };
}

async function logUsage(
  env: GatewayEnv,
  entry: {
    userId: string;
    keyId: string | null;
    pair: string;
    role: string;
    model: string;
    reason: string;
    promptTokens: number;
    completionTokens: number;
    status: number;
  },
) {
  try {
    await env.DB.prepare(
      `INSERT INTO usage_log (id, userId, keyId, pair, role, model, reason, promptTokens, completionTokens, status, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        entry.userId,
        entry.keyId,
        entry.pair,
        entry.role,
        entry.model,
        entry.reason,
        entry.promptTokens,
        entry.completionTokens,
        entry.status,
        new Date().toISOString(),
      )
      .run();
  } catch (err) {
    console.error("usage_log write failed", err);
  }
}

/* ---------- Public /v1/models ---------- */
export function handleModels(): Response {
  const created = Math.floor(Date.now() / 1000);
  const data = [
    ...Object.values(PAIRS).map((p) => ({
      id: p.id,
      object: "model",
      created,
      owned_by: "albireo",
      albireo: { group: p.group, label: p.label, lead: p.lead, sidekick: p.sidekick },
    })),
    {
      id: "albireo/sky",
      object: "model",
      created,
      owned_by: "albireo",
      albireo: { group: "custom", label: "Sky (Custom pair)" },
    },
  ];
  return json({ object: "list", data });
}

/* ---------- Core Proxy Handler for /v1/chat/completions & /v1/messages ---------- */
export async function handleGateway(
  req: Request,
  env: GatewayEnv,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers":
          "authorization, content-type, x-api-key, anthropic-version, anthropic-beta, x-albireo-effort, x-albireo-dial",
      },
    });
  }

  if (url.pathname === "/v1/models" && req.method === "GET") {
    return handleModels();
  }

  const isAnthropic = url.pathname === "/v1/messages";
  const isOpenAI = url.pathname === "/v1/chat/completions";
  if ((!isAnthropic && !isOpenAI) || req.method !== "POST") {
    return json({ error: { message: "Not found", type: "invalid_request_error" } }, 404);
  }

  // 1. Authenticate Albireo API key
  const rawKey = extractApiKey(req);
  if (!rawKey || !rawKey.startsWith("alb_")) {
    return json(
      { error: { message: "Missing or invalid Albireo API key (expected alb_…)", type: "authentication_error" } },
      401,
    );
  }
  const keyHash = await sha256Hex(rawKey);
  const keyRow = await env.DB.prepare(
    `SELECT id, userId FROM api_key WHERE hash = ? AND revokedAt IS NULL`,
  ).bind(keyHash).first<{ id: string; userId: string }>();
  if (!keyRow) {
    return json({ error: { message: "Invalid or revoked Albireo API key", type: "authentication_error" } }, 401);
  }
  ctx.waitUntil(
    env.DB.prepare(`UPDATE api_key SET lastUsedAt = ? WHERE id = ?`)
      .bind(new Date().toISOString(), keyRow.id)
      .run(),
  );

  // 2. Resolve OpenRouter key: user's saved BYOK key first, else platform fallback secret.
  const pkRow = await env.DB.prepare(
    `SELECT ciphertext, iv FROM provider_key WHERE userId = ? AND provider = 'openrouter'`,
  ).bind(keyRow.userId).first<{ ciphertext: string; iv: string }>();

  let openRouterKey: string | null = null;
  if (pkRow) {
    try {
      openRouterKey = await decryptSecret(env, pkRow.ciphertext, pkRow.iv, `${keyRow.userId}:openrouter`);
    } catch {
      return json({ error: { message: "Failed to decrypt saved provider key", type: "server_error" } }, 500);
    }
  } else if (env.OPENROUTER_API_KEY) {
    openRouterKey = env.OPENROUTER_API_KEY;
  }

  if (!openRouterKey) {
    return json(
      {
        error: {
          message: "No OpenRouter key saved on your Albireo account. Add one at /account to call models.",
          type: "invalid_request_error",
        },
      },
      400,
    );
  }

  // 3. Parse body & route pair
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
  }

  const requestedModel = typeof body.model === "string" ? body.model : "albireo/free";
  const pair = await resolvePairForUser(env, keyRow.userId, requestedModel);
  if (!pair) {
    return json(
      { error: { message: `Unknown Albireo model: ${requestedModel}. Call GET /v1/models to list valid pairs.`, type: "invalid_request_error" } },
      400,
    );
  }

  const hdrEffort = req.headers.get("x-albireo-effort")?.toLowerCase();
  const bodyEffort =
    body.reasoning && typeof body.reasoning === "object"
      ? String((body.reasoning as Record<string, unknown>).effort || "").toLowerCase()
      : "";
  const effort = (EFFORTS.has(hdrEffort || "")
    ? hdrEffort
    : EFFORTS.has(bodyEffort)
      ? bodyEffort
      : pair.defaultEffort) as "low" | "medium" | "high";

  const decision = decideRoute(Array.isArray(body.messages) ? body.messages : [], pair, effort, pair.dial);

  // 4. Forward upstream to OpenRouter (native Anthropic /v1/messages OR OpenAI /v1/chat/completions)
  const upstreamUrl = isAnthropic
    ? "https://openrouter.ai/api/v1/messages"
    : "https://openrouter.ai/api/v1/chat/completions";

  const forwardBody: Record<string, unknown> = {
    ...body,
    model: decision.model,
  };
  if (isOpenAI) {
    forwardBody.reasoning = { ...(typeof body.reasoning === "object" && body.reasoning ? (body.reasoning as object) : {}), effort: decision.effort };
  }

  const upstreamHeaders = new Headers({
    "content-type": "application/json",
    "authorization": `Bearer ${openRouterKey}`,
    "http-referer": env.BETTER_AUTH_URL,
    "x-title": "Albireo Fusion",
  });
  if (isAnthropic) {
    upstreamHeaders.set("x-api-key", openRouterKey);
    const av = req.headers.get("anthropic-version");
    const ab = req.headers.get("anthropic-beta");
    upstreamHeaders.set("anthropic-version", av || "2023-06-01");
    if (ab) upstreamHeaders.set("anthropic-beta", ab);
  }

  const upstreamRes = await fetch(upstreamUrl, {
    method: "POST",
    headers: upstreamHeaders,
    body: JSON.stringify(forwardBody),
  });

  const outHeaders = new Headers(upstreamRes.headers);
  outHeaders.set("access-control-allow-origin", "*");
  outHeaders.set("x-albireo-pair", decision.pairId);
  outHeaders.set("x-albireo-role", decision.role);
  outHeaders.set("x-albireo-model", decision.model);
  outHeaders.set("x-albireo-reason", decision.reason);
  outHeaders.set("x-albireo-effort", decision.effort);

  const isStream = body.stream === true || (upstreamRes.headers.get("content-type") || "").includes("text/event-stream");
  if (isStream || !upstreamRes.ok) {
    ctx.waitUntil(
      logUsage(env, {
        userId: keyRow.userId,
        keyId: keyRow.id,
        pair: decision.pairId,
        role: decision.role,
        model: decision.model,
        reason: decision.reason,
        promptTokens: 0,
        completionTokens: 0,
        status: upstreamRes.status,
      }),
    );
    return new Response(upstreamRes.body, { status: upstreamRes.status, headers: outHeaders });
  }

  // Non-streaming: parse usage tokens cleanly before returning.
  const rawText = await upstreamRes.text();
  let promptTokens = 0;
  let completionTokens = 0;
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const u = parsed.usage as Record<string, unknown> | undefined;
    if (u) {
      promptTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
      completionTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
    }
  } catch { /* non-JSON upstream */ }

  ctx.waitUntil(
    logUsage(env, {
      userId: keyRow.userId,
      keyId: keyRow.id,
      pair: decision.pairId,
      role: decision.role,
      model: decision.model,
      reason: decision.reason,
      promptTokens,
      completionTokens,
      status: upstreamRes.status,
    }),
  );
  return new Response(rawText, { status: upstreamRes.status, headers: outHeaders });
}

/* ---------- Signed-In Account Live Test Helper ---------- */
export async function runAccountTest(
  env: GatewayEnv,
  ctx: ExecutionContext,
  userId: string,
  pairId: string,
): Promise<Response> {
  const pkRow = await env.DB.prepare(
    `SELECT ciphertext, iv FROM provider_key WHERE userId = ? AND provider = 'openrouter'`,
  ).bind(userId).first<{ ciphertext: string; iv: string }>();

  const openRouterKey = pkRow
    ? await decryptSecret(env, pkRow.ciphertext, pkRow.iv, `${userId}:openrouter`)
    : env.OPENROUTER_API_KEY || "";
  if (!openRouterKey) {
    return json({ error: "no_openrouter_key", message: "Save your OpenRouter key first." }, 400);
  }

  const pair = await resolvePairForUser(env, userId, pairId || "albireo/free");
  if (!pair) return json({ error: "bad_pair", message: "Unknown pair." }, 400);
  const testMessages = [{ role: "user", content: "Reply with exactly: Albireo online." }];
  const decision = decideRoute(testMessages, pair, pair.defaultEffort);

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${openRouterKey}`,
      "http-referer": env.BETTER_AUTH_URL,
      "x-title": "Albireo Fusion Test",
    },
    body: JSON.stringify({
      model: decision.model,
      messages: testMessages,
      max_tokens: 40,
      reasoning: { effort: decision.effort },
    }),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const u = (data.usage as Record<string, unknown> | undefined) || {};
  ctx.waitUntil(
    logUsage(env, {
      userId,
      keyId: null,
      pair: decision.pairId,
      role: decision.role,
      model: decision.model,
      reason: decision.reason,
      promptTokens: Number(u.prompt_tokens ?? 0) || 0,
      completionTokens: Number(u.completion_tokens ?? 0) || 0,
      status: res.status,
    }),
  );

  if (!res.ok) {
    const errMsg =
      (data.error && typeof data.error === "object" && (data.error as Record<string, unknown>).message) ||
      `OpenRouter returned ${res.status}`;
    return json({ ok: false, status: res.status, error: String(errMsg), routed: decision }, res.status);
  }

  const choices = Array.isArray(data.choices) ? (data.choices as Record<string, unknown>[]) : [];
  const msg = choices[0]?.message as Record<string, unknown> | undefined;
  return json({
    ok: true,
    reply: String(msg?.content || "").trim(),
    routed: decision,
  });
}
