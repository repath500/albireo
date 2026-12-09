# Albireo

Marketing site, sign-in, account API, the Fusion model gateway, the live coding workspace and
**Albireo Orbit** (hosted 24/7 agent VMs), on one Cloudflare Worker.

- `src/` page sources (`_head`, `_nav`, `_footer` partials). `python3 build.py` writes the site to `public/`.
- `worker/index.ts` serves `public/` and the API: Better Auth at `/api/auth/*` (email and password, sessions in D1),
  `/api/me`, `/api/keys`, `/api/provider-keys/openrouter`, `/api/waitlist`, `/api/usage/*`, `/api/ops/telemetry`,
  `/api/orbit/*` and the gateway (`/v1/*`).
- `worker/gateway.ts` Fusion gateway (Lead/Sidekick routing); `worker/telemetry.ts` per-call cost, cache and
  single-model savings; `worker/workspace.ts` live coding workspace; `worker/orbit/` Orbit control plane.
- `orbitd/` the Go daemon that runs on each Orbit VM; `infra/orbit-vm/` VM image sketch.
- `migrations/` D1 schema for `albireo-db`. **Read [`migrations/README.md`](migrations/README.md) before adding one.**
- Orbit overview, architecture, config and launch checklist: [`docs/ORBIT.md`](docs/ORBIT.md).

## Develop and test

```sh
npm ci
npm run typecheck
npm test                                   # gateway, telemetry, usage-api, orbit
(cd orbitd && go test ./... && go vet ./...)
python3 build.py && python3 -m http.server -d public 8000
```

## Deploy (manual; pushing to main deploys nothing)

```sh
npm ci && python3 build.py                 # from a clean copy of main
# apply pending migrations in ledger order (see migrations/README.md), then:
cf deploy                                  # secrets persist between versions
```

Secrets (`BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, `OPENROUTER_API_KEY`) were set on earlier deploys. Never rotate
`ENCRYPTION_KEY` without re-encrypting `provider_key` rows. Optional: `ADMIN_USER_IDS`, `ADMIN_EMAILS`,
`TELEMETRY_BASELINES`, `EUR_USD`, Hetzner settings for Orbit (see `docs/ORBIT.md`).
