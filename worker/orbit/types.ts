import { PAIRS, type FusionPair } from "../catalog";

export const ORBIT_HARNESSES = new Set(["openclaw", "hermes", "goose", "opencode", "pi", "fx"] as const);
export const ORBIT_REGIONS = new Set(["eu", "us"] as const);
export const ORBIT_VM_STATUSES = new Set(["provisioning", "running", "stopped", "error"] as const);

export type Harness = "openclaw" | "hermes" | "goose" | "opencode" | "pi" | "fx";
export type Region = "eu" | "us";
export type VmStatus = "provisioning" | "running" | "stopped" | "error";

export interface OrbitVmRow {
  id: string;
  userId: string;
  status: VmStatus;
  harness: Harness;
  region: Region;
  hostname: string;
  provider: string;
  providerRef: string | null;
  agentTokenHash: string | null;
  connectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Vm {
  id: string;
  status: VmStatus;
  harness: Harness;
  region: Region;
  hostname: string;
  specs: { vcpu: 2; ramGb: 4; diskGb: 40 };
  connected: boolean;
  createdAt: number;
}

export interface Usage {
  period: { start: number; end: number };
  mira: { unlimited: true; requests: number };
  allowance: { limitUsd: number; usedUsd: number };
  credits: { balanceUsd: number };
  exa: { searches: number; searchLimit: 1000; crawls: number; crawlLimit: 1000 };
}

export interface Model {
  id: string;
  label: string;
  tier: "mira" | "higher" | "byok";
  included: boolean;
}

export const VM_SPECS = { vcpu: 2, ramGb: 4, diskGb: 40 } as const;
export const ORBIT_ALLOWANCE_USD = 15;
export const ORBIT_POWER_ALLOWANCE_USD = 30;
export const EXA_MONTHLY_SEARCH_LIMIT = 1000;
export const EXA_MONTHLY_CRAWL_LIMIT = 1000;

export function isoNow(): string {
  return new Date().toISOString();
}

export function epochMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function vmToPublic(row: OrbitVmRow): Vm {
  return {
    id: row.id,
    status: row.status,
    harness: row.harness,
    region: row.region,
    hostname: row.hostname,
    specs: { ...VM_SPECS },
    connected: row.connectedAt !== null,
    createdAt: epochMs(row.createdAt),
  };
}

export function isMiraPair(pair: Pick<FusionPair, "id" | "lead" | "sidekick">): boolean {
  const mira = PAIRS.mira;
  return pair.id === mira.id || (pair.lead === mira.lead && pair.sidekick === mira.sidekick);
}

export function orbitModels(): Model[] {
  const models = Object.values(PAIRS)
    .filter((pair) => pair.group !== "free")
    .map((pair) => ({
      id: pair.id,
      label: pair.label,
      tier: isMiraPair(pair) ? "mira" as const : "higher" as const,
      included: true,
    }));
  models.push({ id: "albireo/sky", label: "Sky (Custom pair)", tier: "higher", included: true });
  return models;
}
