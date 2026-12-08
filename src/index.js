import { checkToken, guard, scanWallet, runScan, trackRecord } from "./agent.js";
import { handleMcp } from "./mcp.js";
import PAGE from "./ui.html";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/" || path === "/index.html") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/mcp") return handleMcp(request, env);
      if (path === "/api/feed") {
        const feed = (await env.KV.get("feed", "json")) || [];
        return json({ pools: feed, attribution: "Data by Coingecko API" });
      }
      if (path === "/api/track-record") return json(await trackRecord(env));
      if (path === "/api/runs") return json((await env.KV.get("runs", "json")) || []);
      let m;
      if ((m = path.match(/^\/api\/check\/([1-9A-HJ-NP-Za-km-z]{32,44})$/))) return json(await checkToken(env, m[1], { deep: url.searchParams.get("deep") !== "0" }));
      if ((m = path.match(/^\/api\/guard\/([1-9A-HJ-NP-Za-km-z]{32,44})$/))) return json(await guard(env, m[1], Number(url.searchParams.get("max_risk") ?? 59)));
      if ((m = path.match(/^\/api\/wallet\/([1-9A-HJ-NP-Za-km-z]{32,44})$/))) return json(await scanWallet(env, m[1]));
      if (path === "/api/scan" && request.method === "POST") {
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== `Bearer ${env.ADMIN_TOKEN}`) return json({ error: "forbidden" }, 403);
        return json(await runScan(env));
      }
      if (path === "/health") return json({ ok: true, keyed: !!env.COINGECKO_API_KEY });
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, e.status === 429 ? 429 : 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScan(env));
  },
};
