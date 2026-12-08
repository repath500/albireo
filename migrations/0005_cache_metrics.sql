-- Track prompt cache hits, reasoning tokens, and TTFT on every gateway call.
ALTER TABLE "usage_log" ADD COLUMN "cachedTokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "usage_log" ADD COLUMN "reasoningTokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "usage_log" ADD COLUMN "ttftMs" INTEGER;
