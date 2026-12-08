-- Per-call detail for the gateway usage log: upstream provider, OpenRouter generation ID, billed cost,
-- latency, finish reason, and why a Sidekick turn fell back to the Lead.
ALTER TABLE "usage_log" ADD COLUMN "provider" TEXT;
ALTER TABLE "usage_log" ADD COLUMN "generationId" TEXT;
ALTER TABLE "usage_log" ADD COLUMN "costUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "latencyMs" INTEGER;
ALTER TABLE "usage_log" ADD COLUMN "finishReason" TEXT;
ALTER TABLE "usage_log" ADD COLUMN "fallback" TEXT;
CREATE INDEX IF NOT EXISTS "usage_log_fallback_idx" ON "usage_log"("fallback") WHERE "fallback" IS NOT NULL;
