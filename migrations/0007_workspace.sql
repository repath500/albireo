-- Live Albireo Coding Workspace: tasks, virtual sandbox files, and Lead/Sidekick message timeline.
CREATE TABLE IF NOT EXISTS "workspace_task" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "title" TEXT NOT NULL,
  "pair" TEXT NOT NULL DEFAULT 'albireo/vega',
  "effort" TEXT NOT NULL DEFAULT 'medium',
  "status" TEXT NOT NULL DEFAULT 'idle',
  "repo" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "workspace_task_userId_idx" ON "workspace_task"("userId", "updatedAt" DESC);

CREATE TABLE IF NOT EXISTS "workspace_file" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "taskId" TEXT NOT NULL REFERENCES "workspace_task"("id") ON DELETE CASCADE,
  "path" TEXT NOT NULL,
  "content" TEXT NOT NULL DEFAULT '',
  "originalContent" TEXT NOT NULL DEFAULT '',
  "updatedAt" TEXT NOT NULL,
  UNIQUE ("taskId", "path")
);
CREATE INDEX IF NOT EXISTS "workspace_file_taskId_idx" ON "workspace_file"("taskId");

CREATE TABLE IF NOT EXISTS "workspace_message" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "taskId" TEXT NOT NULL REFERENCES "workspace_task"("id") ON DELETE CASCADE,
  "kind" TEXT NOT NULL,
  "role" TEXT,
  "model" TEXT,
  "reason" TEXT,
  "content" TEXT NOT NULL DEFAULT '',
  "metaJson" TEXT,
  "createdAt" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS "workspace_message_taskId_idx" ON "workspace_message"("taskId", "createdAt" ASC);
