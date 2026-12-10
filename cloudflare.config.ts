import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  accountId: "9116535aa6e1905a4af2641797e72054",
  worker: {
    name: "albireo",
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-12-07",
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "none",
    },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ name: "albireo-db" }),
      ORBIT_TUNNEL: bindings.durableObject({ worker: "albireo", exportName: "OrbitTunnel" }),
      WORKSPACE_SESSION: bindings.durableObject({ worker: "albireo", exportName: "WorkspaceSession" }),
      ORBIT_PROVIDER: bindings.text("mock"),
      BETTER_AUTH_URL: bindings.text("https://albireo.founder2app.workers.dev"),
      BETTER_AUTH_SECRET: bindings.secret(),
      ENCRYPTION_KEY: bindings.secret(),
      OPENROUTER_API_KEY: bindings.secret(),
    },
    exports: {
      OrbitTunnel: exports.durableObject({ storage: "sqlite" }),
      WorkspaceSession: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
