// Usage telemetry APIs: /api/usage/summary, /api/usage/calls (session auth) and /api/ops/telemetry (admins).
// All reads hit usage_log only (migrations 0002, 0004, 0005, 0009), so they don't depend on 0006-0008.
import {
  chargedUsd,
  decodeCursor,
  DEFAULT_EUR_USD,
  encodeCursor,
  modelLabel,
  modelPrice,
  percentile,
  rangeStart,
} from "./telemetry";

type Row = Record<string, unknown>;
const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v) || 0);
const nOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);
// Failed pre-fallback attempts are diagnostic rows, not customer calls. They reuse the existing
// `fallback` text column with an attempt: prefix so no schema migration is needed.
const CUSTOMER_CALL_SQL = `(fallback IS NULL OR fallback NOT LIKE 'attempt:%')`;

// Shared aggregate columns. Money sums skip NULLs; `pricedCalls` / `baselineCalls` say how many rows they cover.
const AGG = `
  COUNT(*) AS calls,
  SUM(CASE WHEN role = 'sidekick' THEN 1 ELSE 0 END) AS sidekickCalls,
  COALESCE(SUM(promptTokens), 0) AS tokensIn,
  COALESCE(SUM(completionTokens), 0) AS tokensOut,
  COALESCE(SUM(reasoningTokens), 0) AS reasoningTokens,
  COALESCE(SUM(cachedTokens), 0) AS cacheReadTokens,
  COALESCE(SUM(cacheWriteTokens), 0) AS cacheWriteTokens,
  COALESCE(SUM(CASE WHEN role = 'sidekick' THEN promptTokens + completionTokens ELSE 0 END), 0) AS sidekickTokens,
  SUM(costUsd) AS costUsd,
  COUNT(costUsd) AS pricedCalls,
  SUM(baselineUsd) AS baselineUsd,
  COUNT(baselineUsd) AS baselineCalls,
  SUM(savedUsd) AS savedUsd,
  SUM(routeSavedUsd) AS routeSavedUsd,
  SUM(cacheSavedUsd) AS cacheSavedUsd,
  SUM(CASE WHEN fallback IS NOT NULL THEN 1 ELSE 0 END) AS fallbackCalls,
  SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errorCalls`;

export interface Agg {
  calls: number;
  sidekickCalls: number;
  tokensIn: number;
  tokensOut: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sidekickTokens: number;
  costUsd: number | null;
  pricedCalls: number;
  baselineUsd: number | null;
  baselineCalls: number;
  savedUsd: number | null;
  routeSavedUsd: number | null;
  cacheSavedUsd: number | null;
  fallbackCalls: number;
  errorCalls: number;
  /** cacheRead / total input tokens. */
  cacheHitRate: number | null;
  sidekickTokenShare: number | null;
  sidekickCallShare: number | null;
  /** savedUsd / baselineUsd: negative means the pair cost more than the single model. */
  savedPct: number | null;
}

export function shapeAgg(r: Row | null | undefined): Agg {
  const a = {
    calls: n(r?.calls),
    sidekickCalls: n(r?.sidekickCalls),
    tokensIn: n(r?.tokensIn),
    tokensOut: n(r?.tokensOut),
    reasoningTokens: n(r?.reasoningTokens),
    cacheReadTokens: n(r?.cacheReadTokens),
    cacheWriteTokens: n(r?.cacheWriteTokens),
    sidekickTokens: n(r?.sidekickTokens),
    costUsd: nOrNull(r?.costUsd),
    pricedCalls: n(r?.pricedCalls),
    baselineUsd: nOrNull(r?.baselineUsd),
    baselineCalls: n(r?.baselineCalls),
    savedUsd: nOrNull(r?.savedUsd),
    routeSavedUsd: nOrNull(r?.routeSavedUsd),
    cacheSavedUsd: nOrNull(r?.cacheSavedUsd),
    fallbackCalls: n(r?.fallbackCalls),
    errorCalls: n(r?.errorCalls),
  };
  return {
    ...a,
    cacheHitRate: ratio(a.cacheReadTokens, a.tokensIn),
    sidekickTokenShare: ratio(a.sidekickTokens, a.tokensIn + a.tokensOut),
    sidekickCallShare: ratio(a.sidekickCalls, a.calls),
    savedPct: a.savedUsd !== null && a.baselineUsd ? a.savedUsd / a.baselineUsd : null,
  };
}


/* ---------- GET /api/me account overview queries ---------- */
// One array handed to env.DB.batch by index.ts: the eight independent account overview reads
// run in one round trip instead of serially. Kept here so the SQL shape is testable with the
// usage API's sqlite-backed D1 shim.
export function meAccountQueries(db: D1Database, userId: string) {
  return [
    db.prepare(
      `SELECT id, name, prefix, createdAt, lastUsedAt FROM api_key WHERE userId = ? AND revokedAt IS NULL ORDER BY createdAt DESC`,
    ).bind(userId),
    db.prepare(`SELECT provider, last4, updatedAt FROM provider_key WHERE userId = ?`).bind(userId),
    db.prepare(`SELECT plan, createdAt FROM waitlist WHERE userId = ?`).bind(userId),
    db.prepare(`SELECT plan, comped, note, grantedAt FROM user_plan WHERE userId = ?`).bind(userId),
    db.prepare(`SELECT leadModel, sidekickModel, effort, updatedAt FROM custom_pair WHERE userId = ?`).bind(userId),
    db.prepare(
      `SELECT id, slug, leadModel, sidekickModel, dial, effort, leadSource, sidekickSource, verified, updatedAt
       FROM sky_pair WHERE userId = ? ORDER BY updatedAt DESC`,
    ).bind(userId),
    db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN role = 'sidekick' THEN 1 ELSE 0 END) AS sidekickCalls,
              SUM(CASE WHEN role = 'lead' THEN 1 ELSE 0 END) AS leadCalls
       FROM usage_log WHERE userId = ? AND ${CUSTOMER_CALL_SQL}`,
    ).bind(userId),
    db.prepare(
      `SELECT pair, role, model, reason, status, createdAt FROM usage_log WHERE userId = ? AND ${CUSTOMER_CALL_SQL} ORDER BY createdAt DESC LIMIT 8`,
    ).bind(userId),
  ];
}

/* ---------- GET /api/usage/summary?range=24h|7d|30d ---------- */
export async function usageSummary(db: D1Database, userId: string, rangeParam: string | null, now = Date.now()) {
  const { range, since } = rangeStart(rangeParam, now);
  const where = `WHERE userId = ? AND createdAt >= ? AND ${CUSTOMER_CALL_SQL}`;
  const [totals, pairs, models, daily] = await db.batch([
    db.prepare(`SELECT ${AGG} FROM usage_log ${where}`).bind(userId, since),
    db.prepare(
      `SELECT pair, MAX(baselineModel) AS baselineModel, ${AGG} FROM usage_log ${where}
       GROUP BY pair ORDER BY calls DESC LIMIT 50`,
    ).bind(userId, since),
    db.prepare(
      `SELECT model, role, ${AGG} FROM usage_log ${where}
       GROUP BY model, role ORDER BY calls DESC LIMIT 50`,
    ).bind(userId, since),
    db.prepare(
      `SELECT substr(createdAt, 1, 10) AS day, ${AGG} FROM usage_log ${where}
       GROUP BY day ORDER BY day ASC`,
    ).bind(userId, since),
  ]);
  return {
    range,
    since,
    totals: shapeAgg((totals.results as Row[])[0]),
    pairs: (pairs.results as Row[]).map((r) => ({
      pair: String(r.pair),
      baselineModel: (r.baselineModel as string | null) ?? null,
      baselineLabel: modelLabel(r.baselineModel as string | null),
      ...shapeAgg(r),
    })),
    models: (models.results as Row[]).map((r) => ({
      model: String(r.model),
      label: modelLabel(String(r.model)),
      role: String(r.role),
      priced: modelPrice(String(r.model)) !== null,
      ...shapeAgg(r),
    })),
    daily: fillDays((daily.results as Row[]).map((r) => ({ day: String(r.day), ...shapeAgg(r) })), since, now),
  };
}

// Zero-fills days without calls so the chart's x axis is continuous.
function fillDays<T extends { day: string }>(rows: T[], since: string, now: number): (T | (Agg & { day: string }))[] {
  const by = new Map(rows.map((r) => [r.day, r]));
  const out: (T | (Agg & { day: string }))[] = [];
  const start = new Date(since.slice(0, 10) + "T00:00:00Z").getTime();
  for (let t = start; t <= now; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(by.get(day) ?? { day, ...shapeAgg(null) });
  }
  return out;
}

/* ---------- GET /api/usage/calls?cursor=&limit= ---------- */
const CALL_COLS = `id, pair, role, model, reason, status, fallback, finishReason, provider,
  promptTokens AS tokensIn, completionTokens AS tokensOut, reasoningTokens, cachedTokens AS cacheReadTokens,
  cacheWriteTokens, uncachedInputTokens, inputUsd, outputUsd, cacheReadUsd, cacheWriteUsd, costUsd,
  baselineModel, baselineUsd, savedUsd, routeSavedUsd, cacheSavedUsd, ttftMs, latencyMs, createdAt`;

export async function usageCalls(db: D1Database, userId: string, cursorParam: string | null, limitParam: string | null) {
  const rawLimit = limitParam === null || limitParam === "" ? 50 : Number(limitParam);
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    return { error: { message: "limit must be a positive integer", type: "invalid_request_error" } };
  }
  const limit = Math.min(100, rawLimit);
  const cur = decodeCursor(cursorParam);
  const stmt = cur
    ? db.prepare(
        `SELECT ${CALL_COLS} FROM usage_log WHERE userId = ? AND ${CUSTOMER_CALL_SQL} AND (createdAt < ? OR (createdAt = ? AND id < ?))
         ORDER BY createdAt DESC, id DESC LIMIT ?`,
      ).bind(userId, cur.createdAt, cur.createdAt, cur.id, limit + 1)
    : db.prepare(`SELECT ${CALL_COLS} FROM usage_log WHERE userId = ? AND ${CUSTOMER_CALL_SQL} ORDER BY createdAt DESC, id DESC LIMIT ?`)
        .bind(userId, limit + 1);
  const rows = (await stmt.all()).results as Row[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    calls: page.map((r) => ({ ...r, modelLabel: modelLabel(String(r.model)), baselineLabel: modelLabel(r.baselineModel as string | null) })),
    nextCursor: rows.length > limit && last ? encodeCursor(String(last.createdAt), String(last.id)) : null,
  };
}

/* ---------- GET /api/ops/telemetry?range= ---------- */
/**
 * Ops access. Sign-up is email + password without verification, so an email
 * match alone is not proof of identity: someone could register an admin address
 * before its owner does. Admin = user id listed in ADMIN_USER_IDS (unforgeable),
 * or a *verified* email listed in ADMIN_EMAILS.
 */
export function isAdmin(
  user: { id?: string | null; email?: string | null; emailVerified?: boolean | null } | null | undefined,
  adminEmails: string | undefined,
  adminUserIds?: string | undefined,
): boolean {
  if (!user) return false;
  const split = (s: string | undefined) => (s || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (user.id && split(adminUserIds).includes(user.id.toLowerCase())) return true;
  if (!user.email || user.emailVerified !== true) return false;
  return split(adminEmails).includes(user.email.trim().toLowerCase());
}

export async function opsTelemetry(db: D1Database, rangeParam: string | null, eurUsdRaw?: string, now = Date.now()) {
  const { range, since } = rangeStart(rangeParam, now);
  const eurUsd = Number(eurUsdRaw) > 0 ? Number(eurUsdRaw) : DEFAULT_EUR_USD;
  const [pairs, fallbacks, lat, unpriced] = await db.batch([
    db.prepare(
      `SELECT pair, MAX(baselineModel) AS baselineModel, COUNT(DISTINCT userId) AS users, ${AGG}
       FROM usage_log WHERE createdAt >= ? AND ${CUSTOMER_CALL_SQL} GROUP BY pair ORDER BY calls DESC`,
    ).bind(since),
    db.prepare(
      `SELECT pair, CASE WHEN fallback LIKE 'attempt:%' THEN substr(fallback, 9) ELSE fallback END AS fallback,
         COUNT(*) AS calls, SUM(costUsd) AS wastedUsd FROM usage_log
       WHERE createdAt >= ? AND fallback IS NOT NULL GROUP BY pair, fallback ORDER BY calls DESC`,
    ).bind(since),
    // Raw timings for percentiles; bounded so a busy month can't blow the Worker's memory.
    db.prepare(
      `SELECT pair, role, ttftMs, latencyMs FROM usage_log WHERE createdAt >= ? AND ${CUSTOMER_CALL_SQL} AND status < 400
       ORDER BY createdAt DESC LIMIT 50000`,
    ).bind(since),
    db.prepare(
      `SELECT model, COUNT(*) AS calls FROM usage_log WHERE createdAt >= ? AND ${CUSTOMER_CALL_SQL} AND costUsd IS NULL GROUP BY model ORDER BY calls DESC`,
    ).bind(since),
  ]);

  const timings = new Map<string, { ttft: number[]; lat: number[]; ttftLead: number[]; ttftSide: number[] }>();
  for (const r of lat.results as Row[]) {
    const k = String(r.pair);
    let t = timings.get(k);
    if (!t) timings.set(k, (t = { ttft: [], lat: [], ttftLead: [], ttftSide: [] }));
    if (r.ttftMs != null) {
      t.ttft.push(Number(r.ttftMs));
      (r.role === "sidekick" ? t.ttftSide : t.ttftLead).push(Number(r.ttftMs));
    }
    if (r.latencyMs != null) t.lat.push(Number(r.latencyMs));
  }
  const pct = (arr: number[] | undefined) => {
    const s = (arr || []).slice().sort((a, b) => a - b);
    return { p50: percentile(s, 0.5), p95: percentile(s, 0.95), n: s.length };
  };
  const fb = new Map<string, { reason: string; calls: number; wastedUsd: number | null }[]>();
  for (const r of fallbacks.results as Row[]) {
    const k = String(r.pair);
    if (!fb.has(k)) fb.set(k, []);
    fb.get(k)!.push({ reason: String(r.fallback), calls: n(r.calls), wastedUsd: nOrNull(r.wastedUsd) });
  }

  const rows = (pairs.results as Row[]).map((r) => {
    const a = shapeAgg(r);
    const pair = String(r.pair);
    const charged = chargedUsd(pair, a.tokensIn, a.tokensOut, eurUsd);
    const t = timings.get(pair);
    return {
      pair,
      users: n(r.users),
      baselineModel: (r.baselineModel as string | null) ?? null,
      ...a,
      // Notional: tokens x the published per-pair rate (pricing page), converted at eurUsd.
      chargedUsd: charged,
      marginUsd: charged !== null && a.costUsd !== null ? charged - a.costUsd : null,
      marginPct: charged && a.costUsd !== null ? (charged - a.costUsd) / charged : null,
      // True when this pair cost more than running everything on its baseline model.
      losesVsBaseline: a.savedUsd !== null && a.savedUsd < 0,
      ttftMs: pct(t?.ttft),
      ttftLeadMs: pct(t?.ttftLead),
      ttftSidekickMs: pct(t?.ttftSide),
      latencyMs: pct(t?.lat),
      fallbacks: fb.get(pair) || [],
    };
  });
  return {
    range,
    since,
    eurUsd,
    pairs: rows,
    unpricedModels: (unpriced.results as Row[]).map((r) => ({ model: String(r.model), calls: n(r.calls) })),
    notes: [
      "baselineUsd = same tokens on the baseline model at list price, no cache discount.",
      "routeSavedUsd = baseline minus routed models at list price; cacheSavedUsd = cache effect on routed models.",
      "chargedUsd is notional: tokens x published per-pair EUR rate x eurUsd; BYOK users pay OpenRouter directly.",
      "Percentiles are nearest-rank over the latest 50k successful calls in range.",
    ],
  };
}
