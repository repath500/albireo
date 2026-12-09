// Local entry point for the shipped Cloudflare Worker handler.
// Only deployment bindings are replaced. Routing and upstream proxying are unchanged.
import { createServer } from "node:http";
import { handleGateway, type GatewayEnv } from "../../site/worker/gateway";

const localToken = "alb_benchmark_local";
const db = {
  prepare(sql: string) {
    return {
      bind() {
        return this;
      },
      async first() {
        if (sql.includes("FROM api_key")) {
          return { id: "benchmark-key", keyId: "benchmark-key", userId: "benchmark", ciphertext: null, iv: null };
        }
        if (sql.includes("FROM provider_key")) return null;
        throw new Error("Unexpected query in benchmark binding");
      },
      async run() {
        return { success: true };
      },
    };
  },
};
const env = {
  DB: db as unknown as GatewayEnv["DB"],
  ENCRYPTION_KEY: "",
  BETTER_AUTH_URL: "https://albireo.founder2app.workers.dev",
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  ALLOW_PLATFORM_KEY_PAID: "1",
};
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise } as ExecutionContext;
const server = createServer(async (incoming, outgoing) => {
  if (
    incoming.method !== "POST" ||
    incoming.url !== "/v1/chat/completions" ||
    incoming.headers.authorization !== `Bearer ${localToken}`
  ) {
    outgoing.writeHead(404).end();
    return;
  }
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const url = new URL(incoming.url, "http://localhost");
    const request = new Request(url, {
      method: "POST",
      headers: incoming.headers as Record<string, string>,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    const response = await handleGateway(request, env, ctx, url);
    const headers = new Headers(response.headers);
    // Fetch exposes a decoded body but retains the upstream encoding headers.
    headers.delete("content-encoding");
    headers.delete("content-length");
    outgoing.writeHead(response.status, Object.fromEntries(headers));
    outgoing.end(await response.text());
  } catch {
    outgoing.writeHead(502, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ error: { message: "Local gateway upstream request failed" } }));
  }
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object") {
    console.log(`http://127.0.0.1:${address.port}/v1/chat/completions`);
  }
});
