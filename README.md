# AI Traveler Chat — Cloudflare implementation

This is an independent Cloudflare implementation. It is not a migration of the Node/PostgreSQL reference application. It is still under development and is not ready for production use.

## Current capabilities

- Cloudflare Worker with Static Assets and SPA routing.
- D1 and R2 local binding placeholders; they do not connect to any existing database or bucket.
- `/api/health` reports binding presence only. It does not test storage access or claim business readiness.
- Unknown `/api` routes return JSON 404 rather than the SPA.
- Wrangler defaults to local development; public Worker and preview URLs are disabled.
- D1 schema and tested data operations for email challenges, sessions, integer credit accounts, idempotent ledger changes, and refunds.
- Email OTP challenge/session endpoints backed by Resend, with HMAC-only OTP storage, per-address cooldown/quota, attempt limits, and secure cookies. Configure credentials using `.dev.vars.example`.
- Authenticated account/ledger reads and an admin credit adjustment API. Configure `ADMIN_EMAILS` with an exact, verified administrator email; adjustments record the acting user and require an idempotency key and reason.
- Mock-tested OpenAI-compatible chat and explicitly authorized TTS provider components; neither is routed to users or enabled by default.

## Requirements and local checks

- Node.js 22.12 or newer

```sh
npm ci
cp .dev.vars.example .dev.vars
npm test
npm run build
npm run dev
```

Fill `.dev.vars` with a random `OTP_SECRET` (at least 32 characters) and a valid Resend API key/sender before testing email delivery. The Wrangler resource names and D1 ID are placeholders; `npm run dev` applies migrations to the local D1 only. Create dedicated Cloudflare resources before configuring deployment. Never reuse credentials, database IDs, buckets, user data, or production routes from another application.

GitHub Actions runs tests, builds static assets, and checks the local Worker health endpoint on pushes and pull requests. It does not publish or deploy this scaffold.

## Not implemented yet

Chat and TTS HTTP routes, private R2 media ownership/retention, admin UI, pricing policy, and real payments are not implemented. The credit ledger is a tested foundation only; no user-facing usage is charged. Do not deploy this as a production service. Any voice configuration must represent a voice with documented authorization; public-figure impersonation and unlicensed cloning are outside the project scope.

## License

MIT. See [LICENSE](LICENSE).
