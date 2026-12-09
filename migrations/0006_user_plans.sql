-- Active plan/tier grants for Albireo accounts (e.g. starter, pro, ultra).
CREATE TABLE IF NOT EXISTS "user_plan" (
  "userId" TEXT PRIMARY KEY NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "plan" TEXT NOT NULL DEFAULT 'free',
  "comped" INTEGER NOT NULL DEFAULT 0,
  "note" TEXT,
  "grantedAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);
