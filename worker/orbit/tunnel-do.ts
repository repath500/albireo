import { DurableObject } from "cloudflare:workers";
import { OrbitTunnelCore, type TunnelEnv } from "./tunnel";

export class OrbitTunnel extends DurableObject<TunnelEnv> {
  private readonly core: OrbitTunnelCore;

  constructor(ctx: DurableObjectState, env: TunnelEnv) {
    super(ctx, env);
    this.core = new OrbitTunnelCore(ctx, env);
  }

  fetch(req: Request): Promise<Response> {
    return this.core.fetch(req);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.core.webSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    return this.core.webSocketClose(ws, code, reason);
  }

  webSocketError(ws: WebSocket): Promise<void> {
    return this.core.webSocketError(ws);
  }
}
