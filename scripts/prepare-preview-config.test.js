import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./prepare-preview-config.mjs", import.meta.url));
const expected = {
  CLOUDFLARE_ACCOUNT_ID: "02eadb9a36cb7cb7a24bb3847a38ca93",
  CF_PREVIEW_WORKER_NAME: "fengge-llm-preview-20261208",
  CF_PREVIEW_D1_NAME: "fengge-llm-preview-20261208",
  CF_PREVIEW_D1_ID: "b6162ace-e1aa-4450-999e-84a2d5f28cd1",
  CF_PREVIEW_R2_BUCKET: "fengge-llm-preview-20261208"
};

test("preview config pins all Cloudflare targets to the isolated preview resources", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fengge-preview-config-"));
  const path = join(directory, "wrangler.preview.json");
  try {
    const result = spawnSync(process.execPath, [script], {
      env: { ...process.env, ...expected, CF_PREVIEW_CONFIG_PATH: path },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(await readFile(path, "utf8"));
    assert.equal(config.account_id, expected.CLOUDFLARE_ACCOUNT_ID);
    assert.equal(config.name, expected.CF_PREVIEW_WORKER_NAME);
    assert.equal(config.d1_databases[0].database_id, expected.CF_PREVIEW_D1_ID);
    assert.equal(config.d1_databases[0].database_name, expected.CF_PREVIEW_D1_NAME);
    assert.equal(config.r2_buckets[0].bucket_name, expected.CF_PREVIEW_R2_BUCKET);
    assert.equal(config.vars.CHAT_PROVIDER, "openai-compatible");
    assert.equal(config.vars.MODEL_BASE_URL, "https://api.330103.xyz/v1");
    assert.equal(config.vars.MODEL_NAME, "gemini-3.1-flash-lite");
    assert.equal(config.vars.EMAIL_FROM, "noreply@330103.xyz");
    assert.equal(config.vars.TTS_PROVIDER, "disabled");
    assert.equal(config.vars.TTS_VOICE_AUTHORIZED, "false");
    assert.equal(config.workers_dev, true);
    assert.deepEqual(config.routes, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preview config fails closed when any target differs", async () => {
  for (const [name, value] of Object.entries({
    CLOUDFLARE_ACCOUNT_ID: "other-account",
    CF_PREVIEW_WORKER_NAME: "fengge-llm",
    CF_PREVIEW_D1_NAME: "production-db",
    CF_PREVIEW_D1_ID: "00000000-0000-0000-0000-000000000000",
    CF_PREVIEW_R2_BUCKET: "production-media"
  })) {
    const directory = await mkdtemp(join(tmpdir(), "fengge-preview-config-reject-"));
    const path = join(directory, "wrangler.preview.json");
    try {
      const result = spawnSync(process.execPath, [script], {
        env: { ...process.env, ...expected, [name]: value, CF_PREVIEW_CONFIG_PATH: path },
        encoding: "utf8"
      });
      assert.notEqual(result.status, 0, `${name} should be rejected`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
