-- Albireo gateway tables: custom sky pairs and routed usage log.
CREATE TABLE IF NOT EXISTS "custom_pair" (
  "userId" TEXT PRIMARY KEY NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "leadModel" TEXT NOT NULL,
  "sidekickModel" TEXT NOT NULL,
  "effort" TEXT NOT NULL DEFAULT 'medium',
  "updatedAt" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "usage_log" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "keyId" TEXT,
  "pair" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "promptTokens" INTEGER NOT NULL DEFAULT 0,
  "completionTokens" INTEGER NOT NULL DEFAULT 0,
  "status" INTEGER NOT NULL DEFAULT 200,
  "createdAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "usage_log_userId_createdAt_idx" ON "usage_log"("userId", "createdAt" DESC);
