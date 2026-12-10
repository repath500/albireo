-- Workspace v2: VM runtimes, durable runs, subagents and live user control.
-- Additive only: existing sessions keep working on the instant (D1) sandbox ("virtual"); new sessions
-- default to "auto" in the API (best configured VM, else the instant sandbox).
ALTER TABLE "workspace_task" ADD COLUMN "runtime" TEXT NOT NULL DEFAULT 'virtual';
ALTER TABLE "workspace_task" ADD COLUMN "runtimeKind" TEXT;
ALTER TABLE "workspace_task" ADD COLUMN "sandboxId" TEXT;
ALTER TABLE "workspace_task" ADD COLUMN "subagentPolicy" TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE "workspace_task" ADD COLUMN "maxConcurrency" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "workspace_task" ADD COLUMN "spendCapUsd" REAL;
ALTER TABLE "workspace_task" ADD COLUMN "signOff" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "workspace_task" ADD COLUMN "dial" TEXT NOT NULL DEFAULT 'balanced';
ALTER TABLE "workspace_task" ADD COLUMN "runId" TEXT;
ALTER TABLE "workspace_task" ADD COLUMN "pausedReason" TEXT;
ALTER TABLE "workspace_task" ADD COLUMN "prUrl" TEXT;

-- Instant-sandbox tombstones: a base file deleted in a session keeps its row (content '', deleted = 1)
-- so Changes, handoff receipts and PRs can show the deletion. Rows with deleted = 1 are hidden from file lists.
ALTER TABLE "workspace_file" ADD COLUMN "deleted" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "workspace_message" ADD COLUMN "subagentId" TEXT;
ALTER TABLE "workspace_message" ADD COLUMN "runId" TEXT;

-- One row per spawned subagent (explorer / builder / verifier / reviewer).
CREATE TABLE IF NOT EXISTS "workspace_subagent" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "taskId" TEXT NOT NULL REFERENCES "workspace_task"("id") ON DELETE CASCADE,
  "runId" TEXT,
  "parentId" TEXT,
  "role" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "routing" TEXT NOT NULL,
  "pairId" TEXT NOT NULL,
  "leadModel" TEXT NOT NULL,
  "sidekickModel" TEXT NOT NULL,
  "effort" TEXT NOT NULL DEFAULT 'medium',
  "worktree" TEXT,
  "branch" TEXT,
  "briefJson" TEXT NOT NULL,
  "receiptJson" TEXT,
  "mergeJson" TEXT,
  "error" TEXT,
  "costUsd" REAL NOT NULL DEFAULT 0,
  "promptTokens" INTEGER NOT NULL DEFAULT 0,
  "cachedTokens" INTEGER NOT NULL DEFAULT 0,
  "steps" INTEGER NOT NULL DEFAULT 0,
  "startedAt" TEXT,
  "endedAt" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "workspace_subagent_taskId_idx" ON "workspace_subagent"("taskId", "createdAt" ASC);

-- Control queue for runs executing outside a Durable Object (direct mode): the run polls it before
-- each model call and while paused, so a control request can land on any isolate.
CREATE TABLE IF NOT EXISTS "workspace_control" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "taskId" TEXT NOT NULL REFERENCES "workspace_task"("id") ON DELETE CASCADE,
  "runId" TEXT,
  "subagentId" TEXT,
  "action" TEXT NOT NULL,
  "payloadJson" TEXT,
  "createdAt" TEXT NOT NULL,
  "consumedAt" TEXT
);
CREATE INDEX IF NOT EXISTS "workspace_control_pending_idx" ON "workspace_control"("taskId", "consumedAt", "createdAt");
