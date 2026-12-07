# AI Traveler Chat — Cloudflare scaffold

This is an independent Cloudflare Workers implementation scaffold. It is not the Node/PostgreSQL reference application and currently does not implement registration, chat, billing, payments, admin tools, or audio generation.

## Current capabilities

- Cloudflare Worker with Static Assets and SPA routing.
- D1 and R2 local binding placeholders; they do not connect to any existing database or bucket.
- `/api/health` reports binding presence only. It does not test storage access or claim business readiness.
- Unknown `/api` routes return JSON 404 rather than the SPA.
- Wrangler defaults to local development; public Worker and preview URLs are disabled.

## Requirements and local checks

- Node.js 22.12 or newer

```sh
npm ci
npm test
npm run build
npm run dev
```

The Wrangler resource names and D1 ID are placeholders. Create dedicated resources before configuring deployment. Never reuse credentials, database IDs, buckets, user data, or production routes from another application.

GitHub Actions runs tests, builds static assets, and checks the local Worker health endpoint on pushes and pull requests. It does not publish or deploy this scaffold.

## Storage direction for future implementation

Use D1 for application records and an R2 bucket with private access for generated media. Future billing work must establish idempotent, concurrency-safe D1 operations and recovery behavior before enabling charges. This repository currently contains no business schema or billing implementation.

## License

MIT. See [LICENSE](LICENSE).
