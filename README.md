# AI Traveler Chat — Cloudflare implementation

This is an independent Cloudflare implementation. It is not a migration of the Node/PostgreSQL reference application. It is still under development and is not ready for production use.

## Current capabilities

- Cloudflare Worker with Static Assets and SPA routing.
- D1 and R2 local binding placeholders; they do not connect to any existing database or bucket.
- `/api/health` reports binding presence only. It does not test storage access or claim business readiness.
- Unknown `/api` routes return JSON 404 rather than the SPA.
- Wrangler defaults to local development; public Worker and preview URLs are disabled.
- D1 schema and tested data operations for email challenges, sessions, integer credit accounts, idempotent ledger changes, refunds, and private-media ownership metadata.
- Email OTP challenge/session endpoints backed by Resend, with HMAC-only OTP storage, per-address cooldown/quota, attempt limits, and secure cookies. Configure credentials using `.dev.vars.example`.
- Authenticated account/ledger reads and an admin credit adjustment API. Configure `ADMIN_EMAILS` with an exact, verified administrator email; adjustments record the acting user and require an idempotency key and reason.
- Authenticated OpenAI-compatible chat route and a simple chat page. Chat stays disabled until configured; it streams provider chunks, cancels upstream work when the client disconnects, applies a fixed per-request credit cost, limits requests to 30/hour per user, and uses durable idempotency/refund recovery for interrupted requests.
- Private R2 media routes enforce opaque server-generated keys, user ownership, expiration, deletion tombstones, and scheduled bounded cleanup.
- Mock-tested OpenAI-compatible and Fish Audio TTS providers, disabled by default and requiring an explicit voice-authorization setting. Completed media results can be safely replayed with the same idempotency key while the media remains available.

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

GitHub Actions runs tests, builds static assets, and checks the local Worker health endpoint on pushes and pull requests. Its optional automated Cloudflare deployment requires the isolated preview variables, an explicit enable flag, and a least-privilege API token.

### Optional preview deployment

The `deploy-preview` job runs only after CI passes on a push to `main` and the repository variable `CLOUDFLARE_PREVIEW_ENABLED` is set to `true`. This repository pins the preview account and exact isolated D1, R2, and Worker identifiers in `scripts/prepare-preview-config.mjs`; mismatched GitHub variables fail before migration or deployment. On December 8, 2026, the isolated preview was deployed to `https://fengge-llm-preview-20261208.chouvelgis.workers.dev`; its four D1 migrations and SPA health endpoint were verified. The preview has runtime secrets for email OTP and chat, and grants 10 welcome credits to new registrations based on the reference app's 100 tenths setting. These are configured but not yet confirmed end to end: a later verification attempt from the local workstation and browser could not establish TLS to the preview hostname, so no OTP or chat test was sent. TTS remains disabled, and `/api/health` reports binding health only (`businessFeaturesReady: false`). GitHub Actions has the five pinned resource variables but still needs a least-privilege `CLOUDFLARE_API_TOKEN` secret and explicit enable flag to deploy automatically. No production route is configured. Configure a production promotion workflow only after the preview has passed the business and security review.

## Not implemented yet

Admin UI, usage-based pricing, and real payments are not implemented. Chat and TTS currently charge fixed configurable amounts, so they are development policies rather than validated commercial prices. Live OTP delivery and model completion still need end-to-end smoke testing. The service is not ready for production. Any voice configuration must represent a voice with documented authorization; public-figure impersonation and unlicensed cloning are outside the project scope.

## License

MIT. See [LICENSE](LICENSE).
