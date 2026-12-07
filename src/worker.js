function json(body, status = 200, headers = {}) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...headers }
  });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/health") {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      }

      const bindings = {
        database: typeof env.DB?.prepare === "function",
        media: typeof env.MEDIA?.get === "function",
        assets: typeof env.ASSETS?.fetch === "function"
      };
      const bound = Object.values(bindings).every(Boolean);
      return json({
        status: bound ? "ok" : "configuration_incomplete",
        service: "fengge-llm-cloudflare",
        stage: "scaffold",
        bindings,
        storageConnectivity: "not_checked",
        businessFeaturesReady: false
      }, bound ? 200 : 503);
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return json({ error: "not_found" }, 404);
    }

    if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
      return json({ error: "assets_unavailable" }, 503);
    }

    return env.ASSETS.fetch(request);
  }
};
