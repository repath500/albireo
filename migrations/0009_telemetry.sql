-- Gateway telemetry: cache writes, priced cost components, and a single-model baseline per call.
-- Additive only (see migrations/README.md). Does not reference the 0006-0008 tables.
-- Token semantics from this migration on: promptTokens = total input (incl. cache reads and writes);
-- cachedTokens = cache reads; cacheWriteTokens = cache writes; uncachedInputTokens = the rest.
-- Money columns are USD and NULL when the model has no known list price.
ALTER TABLE "usage_log" ADD COLUMN "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "usage_log" ADD COLUMN "uncachedInputTokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "usage_log" ADD COLUMN "inputUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "outputUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "cacheReadUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "cacheWriteUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "baselineModel" TEXT;
ALTER TABLE "usage_log" ADD COLUMN "baselineUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "cacheSavedUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "routeSavedUsd" REAL;
ALTER TABLE "usage_log" ADD COLUMN "savedUsd" REAL;
-- (userId, createdAt) already exists as usage_log_userId_createdAt_idx (0002); repeated here as a no-op guard.
CREATE INDEX IF NOT EXISTS "usage_log_userId_createdAt_idx" ON "usage_log"("userId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "usage_log_pair_createdAt_idx" ON "usage_log"("pair", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "usage_log_createdAt_idx" ON "usage_log"("createdAt" DESC);
