# Coordination

| Task | Worker/model | Write scope | Status | Validation |
|---|---|---|---|---|
| D1 schema/data layer | Existing native worker `cf_worker_skeleton` (model route metadata unavailable in resumed context) | `migrations/`, `src/data/` and matching tests | Complete | 14 D1 integration tests passed with Miniflare/workerd |
| Chat/TTS providers | Existing native worker `cloudflare_arch_review` (model route metadata unavailable in resumed context) | `src/providers/` and matching tests | Complete | 28 mock provider tests passed |
| Spec, integration, deployment | Primary Codex | `specs/002-cloudflare-core/`, auth/session/email, account/admin API, SPA login, migrations, package and docs | In progress | Combined 54 tests, build, audit and local health/migration smoke passed; chat/TTS/R2 routes and Cloudflare account setup are open |

No secrets, production data, voice assets, or external API calls were used by workers. The resumed context does not expose exact worker model IDs, so they are recorded as unavailable rather than inferred.
