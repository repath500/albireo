// WorkspaceSession Durable Object (storage: sqlite): one per Workspace task. Runs survive tab closes,
// any tab can reattach and replay the run, and pause / steer / promote / cancel apply in-process.
import { DurableObject } from "cloudflare:workers";
import type { WorkspaceEnv } from "./runtime";
import { sqlEventLog, WorkspaceSessionCore } from "./session";

const KEEPALIVE_MS = 20_000;

export class WorkspaceSession extends DurableObject<WorkspaceEnv> {
  private readonly core: WorkspaceSessionCore;

  constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
    super(ctx, env);
    this.core = new WorkspaceSessionCore(env, sqlEventLog(ctx.storage.sql), {
      waitUntil: (p) => ctx.waitUntil(p),
      keepAlive: async (on) => {
        if (on) await ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
        else await ctx.storage.deleteAlarm();
      },
    });
  }

  fetch(req: Request): Promise<Response> {
    return this.core.fetch(req);
  }

  // Alarms keep the object resident while a run is in flight (a closed tab sends no more requests).
  async alarm(): Promise<void> {
    if (this.core.isLive) await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }
}
