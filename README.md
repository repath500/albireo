# Albireo site

Marketing site, sign-in and account API for Albireo, on one Cloudflare Worker.

- `src/` page sources (`_head`, `_nav`, `_footer` partials). `python3 build.py` writes the site to `public/`.
- `worker/index.ts` serves `public/` and the API: Better Auth at `/api/auth/*` (email and password, sessions in D1), plus `/api/me`, `/api/keys`, `/api/provider-keys/openrouter` and `/api/waitlist`.
- `migrations/` D1 schema. Database: `albireo-db`.

## Deploy

```sh
npm install
python3 build.py
cf deploy                      # secrets persist between versions
cf d1 migrations apply <db-id> # after adding a migration
```

Secrets (`BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`) were set on the first deploy with `--secrets-file`. Never rotate `ENCRYPTION_KEY` without re-encrypting `provider_key` rows.
