-- Albireo Orbit control-plane metadata. No chat content, memory files, or third-party tool secrets.
CREATE TABLE IF NOT EXISTS "orbit_vm" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL UNIQUE REFERENCES "user"("id") ON DELETE CASCADE,
  "status" TEXT NOT NULL CHECK ("status" IN ('provisioning', 'running', 'stopped', 'error')),
  "harness" TEXT NOT NULL CHECK ("harness" IN ('openclaw', 'hermes', 'goose', 'opencode', 'pi', 'fx')),
  "region" TEXT NOT NULL CHECK ("region" IN ('eu', 'us')),
  "hostname" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'mock',
  "providerRef" TEXT,
  "agentTokenHash" TEXT,
  "connectedAt" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "orbit_vm_agentTokenHash_idx" ON "orbit_vm"("agentTokenHash") WHERE "agentTokenHash" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "orbit_usage" (
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "periodStart" TEXT NOT NULL,
  "miraRequests" INTEGER NOT NULL DEFAULT 0,
  "allowanceUsedUsd" REAL NOT NULL DEFAULT 0,
  "exaSearches" INTEGER NOT NULL DEFAULT 0,
  "exaCrawls" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("userId", "periodStart")
);

-- Subscription rows are written by the billing integration. creditsBalanceUsd is metadata for
-- prepaid credit packs and is never a payment credential or tool secret.
CREATE TABLE IF NOT EXISTS "orbit_subscription" (
  "userId" TEXT PRIMARY KEY NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "status" TEXT NOT NULL,
  "currentPeriodEnd" TEXT,
  "creditsBalanceUsd" REAL NOT NULL DEFAULT 0
);

-- VM-scoped Fusion gateway keys are ordinary api_key rows, but tied back to the single VM they serve.
ALTER TABLE "api_key" ADD COLUMN "vmId" TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS "api_key_vmId_idx" ON "api_key"("vmId") WHERE "vmId" IS NOT NULL;
