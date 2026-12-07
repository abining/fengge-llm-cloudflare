import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

function bindings() {
  return {
    DB: { prepare() { throw new Error("Health must not query storage"); } },
    MEDIA: { get() { throw new Error("Health must not query storage"); } },
    ASSETS: { fetch: () => new Response("asset") }
  };
}

test("health reports binding presence without claiming business readiness", async () => {
  const response = await worker.fetch(new Request("https://local.test/api/health"), bindings());
  const health = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(health.status, "ok");
  assert.deepEqual(health.bindings, { database: true, media: true, assets: true });
  assert.equal(health.storageConnectivity, "not_checked");
  assert.equal(health.businessFeaturesReady, false);
});

test("missing bindings make health unavailable", async () => {
  const response = await worker.fetch(new Request("https://local.test/api/health"), {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).status, "configuration_incomplete");
});

test("health rejects writes with a documented allowed method", async () => {
  const response = await worker.fetch(new Request("https://local.test/api/health", { method: "POST" }), bindings());
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
});

test("unknown API routes never fall through to the SPA", async () => {
  for (const path of ["/api", "/api/unknown", "/api/health/"]) {
    const response = await worker.fetch(new Request(`https://local.test${path}`), bindings());
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not_found" });
  }
});

test("non-API requests preserve the request passed to static assets", async () => {
  const request = new Request("https://local.test/conversations/123?view=compact");
  const env = bindings();
  env.ASSETS.fetch = (received) => {
    assert.equal(received, request);
    return new Response("<main>SPA</main>", { headers: { "content-type": "text/html" } });
  };
  const response = await worker.fetch(request, env);
  assert.equal(await response.text(), "<main>SPA</main>");
});

test("missing assets fail with JSON instead of an unhandled exception", async () => {
  const response = await worker.fetch(new Request("https://local.test/"), {});
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "assets_unavailable" });
});
