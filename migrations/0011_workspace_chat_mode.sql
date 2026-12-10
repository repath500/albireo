-- Workspace Chat Mode: non-coding chat sessions (no files, no VM) with automatic web search.
-- Additive only: every existing session keeps mode 'code'; webSearch is 'auto' | 'always' | 'off'.
ALTER TABLE "workspace_task" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'code';
ALTER TABLE "workspace_task" ADD COLUMN "webSearch" TEXT NOT NULL DEFAULT 'auto';
