import {
  EXA_MONTHLY_CRAWL_LIMIT,
  EXA_MONTHLY_SEARCH_LIMIT,
  ORBIT_ALLOWANCE_USD,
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

export async function hasOrbitEntitlement(env: { DB: D1Database; ORBIT_DEV_OPEN?: string }, userId: string): Promise<boolean> {
  if (env.ORBIT_DEV_OPEN === "1") return true;
  return subscriptionIsActive(await getSubscription(env.DB, userId));
}

export async function getUsageRow(db: D1Database, userId: string, periodStart: string): Promise<OrbitUsageRow> {
  const row = await db.prepare(
    `SELECT * FROM orbit_usage WHERE userId = ? AND periodStart = ?`,
  ).bind(userId, periodStart).first<OrbitUsageRow>();
  return row ?? { userId, periodStart, miraRequests: 0, allowanceUsedUsd: 0, exaSearches: 0, exaCrawls: 0 };
}

export async function usageShape(db: D1Database, userId: string, now = new Date()): Promise<Usage> {
  const period = currentBillingPeriod(now);
  const [usage, subscription] = await Promise.all([getUsageRow(db, userId, period.startIso), getSubscription(db, userId)]);
  return {
    period: { start: period.startMs, end: period.endMs },
    mira: { unlimited: true, requests: Number(usage.miraRequests ?? 0) },
    allowance: { limitUsd: ORBIT_ALLOWANCE_USD, usedUsd: Number(usage.allowanceUsedUsd ?? 0) },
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
): Promise<{ allowanceUsd: number; creditsUsd: number; uncoveredUsd: number }> {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return { allowanceUsd: 0, creditsUsd: 0, uncoveredUsd: 0 };
  const period = currentBillingPeriod(now);
  await db.prepare(
    `INSERT OR IGNORE INTO orbit_usage (userId, periodStart, miraRequests, allowanceUsedUsd, exaSearches, exaCrawls)
     VALUES (?, ?, 0, 0, 0, 0)`,
  ).bind(userId, period.startIso).run();

  const usage = await getUsageRow(db, userId, period.startIso);
  const subscription = await getSubscription(db, userId);
  const allowanceRemaining = Math.max(0, ORBIT_ALLOWANCE_USD - Number(usage.allowanceUsedUsd ?? 0));
  const creditBalance = Math.max(0, Number(subscription?.creditsBalanceUsd ?? 0));
  const allowanceUsd = Math.min(costUsd, allowanceRemaining);
  const creditsUsd = Math.min(costUsd - allowanceUsd, creditBalance);
  const uncoveredUsd = Math.max(0, costUsd - allowanceUsd - creditsUsd);

  if (allowanceUsd > 0) {
    await db.prepare(
      `UPDATE orbit_usage SET allowanceUsedUsd = allowanceUsedUsd + ? WHERE userId = ? AND periodStart = ?`,
    ).bind(allowanceUsd, userId, period.startIso).run();
  }
  if (creditsUsd > 0) {
    await db.prepare(
      `UPDATE orbit_subscription SET creditsBalanceUsd = MAX(0, creditsBalanceUsd - ?) WHERE userId = ?`,
    ).bind(creditsUsd, userId).run();
  }
  return { allowanceUsd, creditsUsd, uncoveredUsd };
}

export async function orbitSpendableBalance(db: D1Database, userId: string, now = new Date()): Promise<number> {
  const period = currentBillingPeriod(now);
  const [usage, subscription] = await Promise.all([getUsageRow(db, userId, period.startIso), getSubscription(db, userId)]);
  const allowanceRemaining = Math.max(0, ORBIT_ALLOWANCE_USD - Number(usage.allowanceUsedUsd ?? 0));
  return allowanceRemaining + Math.max(0, Number(subscription?.creditsBalanceUsd ?? 0));
}
