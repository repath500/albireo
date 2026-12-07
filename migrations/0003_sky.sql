-- Named Sky custom pairs with Eco/Balanced/Max dial, per-slot sources, and verification status.
CREATE TABLE IF NOT EXISTS "sky_pair" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "slug" TEXT NOT NULL,
  "leadModel" TEXT NOT NULL,
  "sidekickModel" TEXT NOT NULL,
  "dial" TEXT NOT NULL DEFAULT 'balanced',
  "effort" TEXT NOT NULL DEFAULT 'medium',
  "leadSource" TEXT NOT NULL DEFAULT 'credits',
  "sidekickSource" TEXT NOT NULL DEFAULT 'credits',
  "verified" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  UNIQUE ("userId", "slug")
);
CREATE INDEX IF NOT EXISTS "sky_pair_userId_idx" ON "sky_pair"("userId");
