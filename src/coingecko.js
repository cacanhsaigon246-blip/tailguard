// Thin Coingecko API client. The key lives in a Worker secret, never in the repo.
// COINGECKO_API_KEY + COINGECKO_PLAN ("pro" for Analyst/Lite/Pro keys, "demo" for demo keys).
// With no key it falls back to GeckoTerminal's keyless public API (Coingecko's own onchain API,
// ~30 calls/min), so a judge can run the project without signing up for anything.

const PRO = "https://pro-api.coingecko.com/api/v3";
const PUBLIC = "https://api.coingecko.com/api/v3";
const KEYLESS_ONCHAIN = "https://api.geckoterminal.com/api/v2";

export function cgBase(env) {
  if (env.COINGECKO_API_KEY && (env.COINGECKO_PLAN || "pro") === "pro") return PRO;
  return PUBLIC;
}

function headers(env) {
  const h = { accept: "application/json", "user-agent": "TailGuard/0.1 (Solana long-tail risk agent; +https://github.com/cacanhsaigon246-blip/tailguard)" };
  if (!env.COINGECKO_API_KEY) return h;
  if ((env.COINGECKO_PLAN || "pro") === "pro") h["x-cg-pro-api-key"] = env.COINGECKO_API_KEY;
  else h["x-cg-demo-api-key"] = env.COINGECKO_API_KEY;
  return h;
}

// Public, key-free URL of the same call, shown to users as the evidence link.
export function evidenceUrl(path) {
  return `${PRO}${path}`;
}

export async function cg(env, path, { ttl = 60 } = {}) {
  const url = !env.COINGECKO_API_KEY && path.startsWith("/onchain/") ? KEYLESS_ONCHAIN + path.slice("/onchain".length) : cgBase(env) + path;
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request("https://cache.tailguard.local" + path);
  const h = headers(env);
  if (!env.COINGECKO_API_KEY) h.accept = "application/json;version=20230302";
  if (cache && ttl > 0) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit.json();
  }
  let res = await fetch(url, { headers: h });
  if (res.status === 429 && !env.COINGECKO_API_KEY) {
    await new Promise((r) => setTimeout(r, 1200)); // keyless: one polite retry
    res = await fetch(url, { headers: h });
  }
  // A demo key sent to the pro host (or the reverse) is refused; retry once on the other host.
  if (env.COINGECKO_API_KEY && [400, 401, 403].includes(res.status)) {
    const alt = (env.COINGECKO_PLAN || "pro") === "pro" ? { ...env, COINGECKO_PLAN: "demo" } : { ...env, COINGECKO_PLAN: "pro" };
    const h2 = headers(alt);
    const r2 = await fetch(cgBase(alt) + path, { headers: h2 });
    if (r2.ok) res = r2;
  }
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`coingecko ${res.status} on ${path}: ${body.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  if (cache && ttl > 0) {
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(json), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` },
      })
    );
  }
  return json;
}

const NET = "solana";
export const STABLE_OR_NATIVE = new Set([
  "So11111111111111111111111111111111111111112", // wSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export const newPools = (env, page = 1) =>
  cg(env, `/onchain/networks/${NET}/new_pools?page=${page}&include=base_token,quote_token,dex`, { ttl: 60 });

export const tokenInfo = (env, mint) => cg(env, `/onchain/networks/${NET}/tokens/${mint}/info`, { ttl: 600 });

export const tokenPools = (env, mint) =>
  cg(env, `/onchain/networks/${NET}/tokens/${mint}/pools?page=1&include=dex`, { ttl: 120 });

export const poolsMulti = (env, addrs) =>
  cg(env, `/onchain/networks/${NET}/pools/multi/${addrs.join(",")}`, { ttl: 0 });

export const tokenPrice = (env, mints) =>
  cg(env, `/onchain/simple/networks/${NET}/token_price/${mints.join(",")}?include_24hr_price_change=true&include_total_reserve_in_usd=true`, { ttl: 60 });

// Pick the long-tail token of a pool (not SOL/USDC/USDT).
export function subjectOfPool(pool) {
  const base = pool.relationships?.base_token?.data?.id?.replace(/^solana_/, "");
  const quote = pool.relationships?.quote_token?.data?.id?.replace(/^solana_/, "");
  if (base && !STABLE_OR_NATIVE.has(base)) return base;
  if (quote && !STABLE_OR_NATIVE.has(quote)) return quote;
  return null;
}

export function includedToken(json, mint) {
  return (json.included || []).find((x) => x.type === "token" && x.attributes?.address === mint)?.attributes;
}
