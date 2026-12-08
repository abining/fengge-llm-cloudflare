import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const required = (name) => {
  const value = process.env[name]?.trim();
  if (!value || value.length > 255) throw new Error(`Missing or invalid ${name}`);
  return value;
};

// Pin this repository's deploy workflow to the dedicated preview resources
// provisioned for it. This prevents a mistaken GitHub variable from pointing
// migrations or a deployment at an unrelated account or production resource.
const expected = {
  CLOUDFLARE_ACCOUNT_ID: "02eadb9a36cb7cb7a24bb3847a38ca93",
  CF_PREVIEW_WORKER_NAME: "fengge-llm-preview-20261208",
  CF_PREVIEW_D1_NAME: "fengge-llm-preview-20261208",
  CF_PREVIEW_D1_ID: "b6162ace-e1aa-4450-999e-84a2d5f28cd1",
  CF_PREVIEW_R2_BUCKET: "fengge-llm-preview-20261208"
};

const configured = Object.fromEntries(Object.keys(expected).map((name) => [name, required(name)]));
for (const [name, value] of Object.entries(expected)) {
  if (configured[name] !== value) throw new Error(`${name} must identify the dedicated Cloudflare preview resource`);
}

const config = {
  name: configured.CF_PREVIEW_WORKER_NAME,
  account_id: configured.CLOUDFLARE_ACCOUNT_ID,
  main: fileURLToPath(new URL("../src/worker.js", import.meta.url)),
  compatibility_date: "2026-12-07",
  triggers: { crons: ["*/15 * * * *"] },
  workers_dev: true,
  preview_urls: true,
  assets: {
    directory: fileURLToPath(new URL("../dist", import.meta.url)),
    binding: "ASSETS",
    not_found_handling: "single-page-application",
    run_worker_first: ["/api", "/api/*"]
  },
  d1_databases: [{
    binding: "DB",
    database_name: configured.CF_PREVIEW_D1_NAME,
    database_id: configured.CF_PREVIEW_D1_ID,
    migrations_dir: fileURLToPath(new URL("../migrations", import.meta.url))
  }],
  r2_buckets: [{ binding: "MEDIA", bucket_name: configured.CF_PREVIEW_R2_BUCKET }],
  vars: {
    CHAT_PROVIDER: "openai-compatible",
    MODEL_BASE_URL: "https://api.330103.xyz/v1",
    MODEL_NAME: "gemini-3.1-flash-lite",
    MODEL_MAX_TOKENS: "1500",
    CHAT_CREDIT_COST: "1",
    EMAIL_FROM: "noreply@330103.xyz",
    TTS_PROVIDER: "disabled",
    TTS_VOICE_AUTHORIZED: "false"
  }
};

await writeFile(required("CF_PREVIEW_CONFIG_PATH"), `${JSON.stringify(config, null, 2)}\n`, { flag: "wx" });
