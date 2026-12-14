/**
 * Single source of truth for plan tiers. Import from here; do not redeclare plan sets elsewhere.
 * Tier ids are internal: pro = "Go", ultra = "Max", power = "Power" (see src/pricing.html).
 */

/** Every plan id that may be stored in user_plan.plan. */
export const ALL_PLANS = new Set(["starter", "pro", "ultra", "power", "credits", "orbit", "orbit-go", "orbit-max"]);

/** Plans whose included usage may be spent on the platform OpenRouter key for any Albireo pair. */
export const PAID_PLANS = new Set(["starter", "pro", "ultra", "power"]);

/** Monthly included usage on the platform key, in USD, matching src/pricing.html. */
export const PLAN_ALLOWANCE_USD: Record<string, number> = {
  free: 2,
  starter: 15,
  pro: 100,
  ultra: 275,
  power: 600,
};

export function isPaidPlan(plan: string | null | undefined): boolean {
  return Boolean(plan && PAID_PLANS.has(plan));
}

/** Allowance for a plan; unknown plans fall back to the free allowance so spend is never uncapped. */
export function planAllowanceUsd(plan: string | null | undefined): number {
  return PLAN_ALLOWANCE_USD[plan || "free"] ?? PLAN_ALLOWANCE_USD.free;
}
