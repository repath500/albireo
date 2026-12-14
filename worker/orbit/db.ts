import {
  EXA_MONTHLY_CRAWL_LIMIT,
  EXA_MONTHLY_SEARCH_LIMIT,
  ORBIT_ALLOWANCE_USD,
  ORBIT_POWER_ALLOWANCE_USD,
  type OrbitVmRow,
  type Usage,
} from "./types";

export interface OrbitUsageRow {
  userId: string;
  periodStart: string;
  miraRequests: number;
  allowanceUsedUsd: number;
  exaSearches: number;
  exaCrawls: number;
}

export interface OrbitSubscriptionRow {
  userId: string;
  status: string;
  currentPeriodEnd: string | null;
  creditsBalanceUsd: number;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const raw = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${prefix}${raw}`;
}

export async function getVmForUser(db: D1Database, userId: string): Promise<OrbitVmRow | null> {
  return db.prepare(`SELECT * FROM orbit_vm WHERE userId = ?`).bind(userId).first<OrbitVmRow>();
}

export async function getVmById(db: D1Database, vmId: string): Promise<OrbitVmRow | null> {
  return db.prepare(`SELECT * FROM orbit_vm WHERE id = ?`).bind(vmId).first<OrbitVmRow>();
}

export async function getVmByAgentToken(db: D1Database, token: string): Promise<OrbitVmRow | null> {
  if (!token) return null;
  const hash = await sha256Hex(token);
  return db.prepare(`SELECT * FROM orbit_vm WHERE agentTokenHash = ?`).bind(hash).first<OrbitVmRow>();
}

export async function saveVmStatus(
  db: D1Database,
  vmId: string,
  status: OrbitVmRow["status"],
  updatedAt = new Date().toISOString(),
): Promise<void> {
  await db.prepare(`UPDATE orbit_vm SET status = ?, updatedAt = ? WHERE id = ?`).bind(status, updatedAt, vmId).run();
}

export function currentBillingPeriod(now = new Date()): { startIso: string; endIso: string; startMs: number; endMs: number } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { startIso: start.toISOString(), endIso: end.toISOString(), startMs: start.getTime(), endMs: end.getTime() };
}

export async function getSubscription(db: D1Database, userId: string): Promise<OrbitSubscriptionRow | null> {
  return db.prepare(`SELECT * FROM orbit_subscription WHERE userId = ?`).bind(userId).first<OrbitSubscriptionRow>();
}

export function subscriptionIsActive(row: OrbitSubscriptionRow | null, nowMs = Date.now()): boolean {
  if (!row || row.status !== "active") return false;
  if (!row.currentPeriodEnd) return true;
  return Date.parse(row.currentPeriodEnd) > nowMs;
}

export async function orbitAllowanceLimitUsd(db: D1Database, userId: string): Promise<number> {
  const plan = await db.prepare(`SELECT plan FROM user_plan WHERE userId = ?`).bind(userId).first<{ plan: string }>();
  return plan?.plan === "power" ? ORBIT_POWER_ALLOWANCE_USD : ORBIT_ALLOWANCE_USD;
}

function writeChanges(result: unknown): number {
  const row = result as { meta?: { changes?: number }; changes?: number } | null;
  if (typeof row?.meta?.changes === "number") return row.meta.changes;
  if (typeof row?.changes === "number") return row.changes;
  return 0;
}

export async function hasOrbitEntitlement(env: { DB: D1Database; ORBIT_DEV_OPEN?: string }, userId: string): Promise<boolean> {
  if (env.ORBIT_DEV_OPEN === "1") return true;
  if (subscriptionIsActive(await getSubscription(env.DB, userId))) return true;
  const plan = await env.DB.prepare(`SELECT plan FROM user_plan WHERE userId = ?`).bind(userId).first<{ plan: string }>();
  return plan?.plan === "power";
}

export async function getUsageRow(db: D1Database, userId: string, periodStart: string): Promise<OrbitUsageRow> {
  const row = await db.prepare(
    `SELECT * FROM orbit_usage WHERE userId = ? AND periodStart = ?`,
  ).bind(userId, periodStart).first<OrbitUsageRow>();
  return row ?? { userId, periodStart, miraRequests: 0, allowanceUsedUsd: 0, exaSearches: 0, exaCrawls: 0 };
}

export async function usageShape(db: D1Database, userId: string, now = new Date()): Promise<Usage> {
  const period = currentBillingPeriod(now);
  const [usage, subscription, allowanceLimit] = await Promise.all([
    getUsageRow(db, userId, period.startIso),
    getSubscription(db, userId),
    orbitAllowanceLimitUsd(db, userId),
  ]);
  return {
    period: { start: period.startMs, end: period.endMs },
    mira: { unlimited: true, requests: Number(usage.miraRequests ?? 0) },
    allowance: { limitUsd: allowanceLimit, usedUsd: Number(usage.allowanceUsedUsd ?? 0) },
    credits: { balanceUsd: Number(subscription?.creditsBalanceUsd ?? 0) },
    exa: {
      searches: Number(usage.exaSearches ?? 0),
      searchLimit: EXA_MONTHLY_SEARCH_LIMIT,
      crawls: Number(usage.exaCrawls ?? 0),
      crawlLimit: EXA_MONTHLY_CRAWL_LIMIT,
    },
  };
}

export async function incrementOrbitMira(db: D1Database, userId: string, now = new Date()): Promise<void> {
  const period = currentBillingPeriod(now);
  await db.prepare(
    `INSERT INTO orbit_usage (userId, periodStart, miraRequests, allowanceUsedUsd, exaSearches, exaCrawls)
     VALUES (?, ?, 1, 0, 0, 0)
     ON CONFLICT (userId, periodStart) DO UPDATE SET miraRequests = miraRequests + 1`,
  ).bind(userId, period.startIso).run();
}

export async function incrementOrbitExa(
  db: D1Database,
  userId: string,
  searches: number,
  crawls: number,
  now = new Date(),
): Promise<void> {
  const period = currentBillingPeriod(now);
  await db.prepare(
    `INSERT INTO orbit_usage (userId, periodStart, miraRequests, allowanceUsedUsd, exaSearches, exaCrawls)
     VALUES (?, ?, 0, 0, ?, ?)
     ON CONFLICT (userId, periodStart) DO UPDATE SET
       exaSearches = exaSearches + excluded.exaSearches,
       exaCrawls = exaCrawls + excluded.exaCrawls`,
  ).bind(userId, period.startIso, searches, crawls).run();
}

/**
 * Charges actual upstream cost to the monthly Orbit allowance first and prepaid credits second.
 * Returns the amount that could not be covered (normally zero; a positive value is reconciliation metadata).
 */
export async function chargeOrbitUsage(
  db: D1Database,
  userId: string,
  costUsd: number,
  now = new Date(),
): Promise<{ allowanceUsd: number; creditsUsd: number; uncoveredUsd: number; covered: boolean }> {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return { allowanceUsd: 0, creditsUsd: 0, uncoveredUsd: 0, covered: true };
  const period = currentBillingPeriod(now);
  await db.prepare(
    `INSERT OR IGNORE INTO orbit_usage (userId, periodStart, miraRequests, allowanceUsedUsd, exaSearches, exaCrawls)
     VALUES (?, ?, 0, 0, 0, 0)`,
  ).bind(userId, period.startIso).run();

  const allowanceLimit = await orbitAllowanceLimitUsd(db, userId);
  let allowanceUsd = 0;
  // Compare-and-swap retry loop. The UPDATE itself is conditional on the exact
  // value read, so a concurrent charge cannot double-spend the remaining pool.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const usage = await getUsageRow(db, userId, period.startIso);
    const used = Math.max(0, Number(usage.allowanceUsedUsd ?? 0));
    allowanceUsd = Math.min(costUsd, Math.max(0, allowanceLimit - used));
    if (allowanceUsd <= 0) break;
    const result = await db.prepare(
      `UPDATE orbit_usage SET allowanceUsedUsd = ?
       WHERE userId = ? AND periodStart = ? AND allowanceUsedUsd = ?`,
    ).bind(used + allowanceUsd, userId, period.startIso, used).run();
    if (writeChanges(result) === 1) break;
    if (attempt === 15) throw new Error("orbit allowance charge contention");
  }

  let creditsUsd = 0;
  const creditNeed = costUsd - allowanceUsd;
  if (creditNeed > 0) {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const subscription = await getSubscription(db, userId);
      if (!subscription) break;
      const balance = Math.max(0, Number(subscription.creditsBalanceUsd ?? 0));
      creditsUsd = Math.min(creditNeed, balance);
      if (creditsUsd <= 0) break;
      const result = await db.prepare(
        `UPDATE orbit_subscription SET creditsBalanceUsd = ?
         WHERE userId = ? AND creditsBalanceUsd = ?`,
      ).bind(balance - creditsUsd, userId, balance).run();
      if (writeChanges(result) === 1) break;
      if (attempt === 15) throw new Error("orbit credit charge contention");
    }
  }

  const uncoveredUsd = Math.max(0, costUsd - allowanceUsd - creditsUsd);
  return { allowanceUsd, creditsUsd, uncoveredUsd, covered: uncoveredUsd <= 1e-9 };
}

export async function orbitSpendableBalance(db: D1Database, userId: string, now = new Date()): Promise<number> {
  const period = currentBillingPeriod(now);
  const [usage, subscription, allowanceLimit] = await Promise.all([
    getUsageRow(db, userId, period.startIso),
    getSubscription(db, userId),
    orbitAllowanceLimitUsd(db, userId),
  ]);
  const allowanceRemaining = Math.max(0, allowanceLimit - Number(usage.allowanceUsedUsd ?? 0));
  return allowanceRemaining + Math.max(0, Number(subscription?.creditsBalanceUsd ?? 0));
}
