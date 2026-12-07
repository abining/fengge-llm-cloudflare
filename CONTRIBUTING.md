# Contributing

Keep the Cloudflare implementation independent from the Node/PostgreSQL reference project. Do not add personal data, secrets, copied production configuration, unlicensed identity assets, or generated user media.

Before opening a pull request, run `npm ci`, `npm test`, and `npm run build`. Changes to Worker routes or bindings should include focused tests and keep local and production resource names clearly separated.
