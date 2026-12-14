// OrbitTunnel relays protocol frames between browsers and the VM's orbitd process.
// Frames are forwarded in memory only; chat content is never written to D1 or DO storage.

export interface TunnelEnv {
  DB: D1Database;
  ORBIT_DEV_OPEN?: string;
}

type Role = "browser" | "agent";

interface Attachment {
  role: Role;
  vmId: string;
  harness: string;
  connectedAt: number;
}

function safeSend(ws: WebSocket, value: unknown): void {
  try {
    ws.send(typeof value === "string" ? value : JSON.stringify(value));
  } catch {
    // Closing sockets are dropped by the runtime; relaying must not fail the peer.
  }
}

function attachment(ws: WebSocket): Attachment | null {
  const value = ws.deserializeAttachment() as Attachment | null;
  return value && typeof value === "object" && (value.role === "browser" || value.role === "agent") ? value : null;
}

function statusFrame(connected: boolean, harness: string): Record<string, unknown> {
  return { type: "vm.status", connected, harness };
}

export function mockRpcResult(frame: Record<string, unknown>, harness: string): Record<string, unknown> {
  const id = frame.id;
  const method = typeof frame.method === "string" ? frame.method : "";
  const ok = (result: unknown) => ({ id, type: "rpc.result", ok: true, result });
  const fail = (error: string) => ({ id, type: "rpc.result", ok: false, error });
  switch (method) {
    case "harness.info":
      return ok({ harness, version: "mock", capabilities: ["chat", "rpc", "cron", "files"] });
    case "threads.list":
    case "crons.list":
    case "skills.list":
    case "channels.list":
    case "secrets.list":
      return ok([]);
    case "threads.get":
      return ok({ messages: [] });
    case "files.list":
      return ok([]);
    case "files.read":
      return fail("mock file does not exist");
    case "settings.get":
      return ok({ defaultModel: "albireo/mira", cronModel: "albireo/mira", heartbeatMinutes: 30, persona: "" });
    case "threads.delete":
    case "threads.rename":
    case "crons.upsert":
    case "crons.delete":
    case "crons.run":
    case "secrets.set":
    case "secrets.delete":
    case "channels.connect":
    case "settings.set":
      return ok({ ok: true });
    default:
      return fail(`mock does not implement ${method || "unknown method"}`);
  }
}

export function mockChatFrames(frame: Record<string, unknown>, harness: string): Record<string, unknown>[] {
  const runId = crypto.randomUUID();
  const threadId = typeof frame.threadId === "string" && frame.threadId ? frame.threadId : crypto.randomUUID();
  const model = typeof frame.model === "string" && frame.model ? frame.model : "albireo/mira";
  const startedAt = Date.now();
  const events: Record<string, unknown>[] = [
    { type: "run.start", runId, threadId, model, startedAt },
    { type: "run.event", runId, event: { kind: "step.start", stepId: "step-1", title: "Thinking" } },
    { type: "run.event", runId, event: { kind: "reasoning.delta", text: "Checking the request locally. " } },
  ];

  const tools = frame.tools as Record<string, unknown> | undefined;
  if (tools?.search) {
    events.push(
      { type: "run.event", runId, event: { kind: "tool.call", callId: "search-1", stepId: "step-1", name: "web_search_exa", input: { query: "orbit mock search" } } },
      {
        type: "run.event",
        runId,
        event: {
          kind: "search.results",
          callId: "search-1",
          query: "orbit mock search",
          results: [{ title: "Orbit mock result", url: "https://example.com/orbit-mock", snippet: "A deterministic search result for local UI development." }],
        },
      },
      { type: "run.event", runId, event: { kind: "tool.result", callId: "search-1", ok: true, output: { results: 1 }, ms: 12 } },
    );
  }

  events.push(
    { type: "run.event", runId, event: { kind: "step.end", stepId: "step-1", status: "ok" } },
    { type: "run.event", runId, event: { kind: "text.delta", text: "Orbit mock agent online. " } },
    { type: "run.event", runId, event: { kind: "text.delta", text: `This is a scripted ${harness} run for UI development.` } },
    {
      type: "run.end",
      runId,
      status: "done",
      usage: { inputTokens: 12, outputTokens: 18, costUsd: 0, billedTo: model.includes("mira") ? "mira" : "allowance" },
    },
  );
  return events;
}

export class OrbitTunnelCore {
  constructor(private readonly ctx: DurableObjectState, private readonly env: TunnelEnv) {}

  private sockets(role?: Role): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      const att = attachment(ws);
      return att && (!role || att.role === role);
    });
  }

  private agentOnline(): boolean {
    return this.sockets("agent").length > 0;
  }

  private broadcastToBrowsers(value: unknown): void {
    for (const ws of this.sockets("browser")) safeSend(ws, value);
  }

  private async setConnected(vmId: string, connected: boolean): Promise<void> {
    await this.env.DB.prepare(`UPDATE orbit_vm SET connectedAt = ? WHERE id = ?`)
      .bind(connected ? new Date().toISOString() : null, vmId)
      .run();
  }


  disconnectAll(reason = "credentials revoked"): number {
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      try { ws.close(1012, reason); } catch { /* already closing */ }
    }
    return sockets.length;
  }

  async fetch(req: Request): Promise<Response> {
    const internalUrl = new URL(req.url);
    if (req.method === "POST" && internalUrl.pathname === "/internal/disconnect") {
      const first = this.ctx.getWebSockets().map((ws) => attachment(ws)).find((att) => att?.vmId);
      const disconnected = this.disconnectAll(internalUrl.searchParams.get("reason") || "credentials revoked");
      if (first?.vmId) await this.setConnected(first.vmId, false).catch(() => {});
      return new Response(JSON.stringify({ ok: true, disconnected }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if ((req.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const url = new URL(req.url);
    const role = url.searchParams.get("role");
    const vmId = url.searchParams.get("vmId") || "";
    const harness = url.searchParams.get("harness") || "hermes";
    if ((role !== "browser" && role !== "agent") || !vmId) return new Response("Bad tunnel request", { status: 400 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role, vmId, harness, connectedAt: Date.now() } satisfies Attachment);

    if (role === "agent") {
      await this.setConnected(vmId, true);
      this.broadcastToBrowsers(statusFrame(true, harness));
      for (const old of this.sockets("agent")) {
        if (old !== server) {
          try { old.close(1012, "replaced by new orbitd connection"); } catch { /* already closing */ }
        }
      }
    } else {
      safeSend(server, statusFrame(this.agentOnline(), harness));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = attachment(ws);
    if (!att || typeof message !== "string") return;

    if (att.role === "agent") {
      this.broadcastToBrowsers(message);
      return;
    }

    const agents = this.sockets("agent");
    if (agents.length > 0) {
      safeSend(agents[0], message);
      return;
    }

    let frame: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(message) as unknown;
      if (parsed && typeof parsed === "object") frame = parsed as Record<string, unknown>;
    } catch {
      frame = null;
    }
    if (!frame) return;

    if (this.env.ORBIT_DEV_OPEN === "1") {
      if (frame.type === "rpc") {
        safeSend(ws, mockRpcResult(frame, att.harness));
        return;
      }
      if (frame.type === "chat.send") {
        for (const event of mockChatFrames(frame, att.harness)) safeSend(ws, event);
        return;
      }
      if (frame.type === "chat.stop") return;
    }

    if (frame.type === "rpc" && frame.id !== undefined) {
      safeSend(ws, { id: frame.id, type: "rpc.result", ok: false, error: "vm offline" });
    } else {
      safeSend(ws, statusFrame(false, att.harness));
    }
  }

  private async agentDisconnected(ws: WebSocket, att: Attachment): Promise<void> {
    const remainingAgents = this.sockets("agent").filter((candidate) => candidate !== ws);
    if (remainingAgents.length === 0) {
      await this.setConnected(att.vmId, false).catch((err) => console.error("orbit connectedAt clear failed", err));
      this.broadcastToBrowsers(statusFrame(false, att.harness));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const att = attachment(ws);
    if (att?.role === "agent") await this.agentDisconnected(ws, att);
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
    else ws.close();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const att = attachment(ws);
    if (att?.role === "agent") await this.agentDisconnected(ws, att);
    try { ws.close(1011, "websocket error"); } catch { /* already closed */ }
  }
}
