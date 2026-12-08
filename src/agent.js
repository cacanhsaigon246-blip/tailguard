import { newPools, tokenInfo, tokenPools, tokenPrice, subjectOfPool, includedToken, STABLE_OR_NATIVE } from "./coingecko.js";
import { mintsOnChain, largestHolders, walletTokens, isSolanaAddress } from "./solana.js";
import { scoreToken, hoursSince } from "./score.js";

const FEED_MAX = 300;
const PENDING_MAX = 8000; // 24h of intake (20 per 5-min run = 5,760) plus margin
const RECHECK_AFTER_H = 24;

const keyed = (env) => !!env.COINGECKO_API_KEY;

// ---------- On-demand due diligence for one mint ----------
export async function checkToken(env, mint, { deep = true, memo = true } = {}) {
  if (!isSolanaAddress(mint)) throw new Error("not a Solana address");
  const [infoRes, poolsRes, chainRes] = await Promise.allSettled([
    tokenInfo(env, mint),
    tokenPools(env, mint),
    mintsOnChain(env, [mint]),
  ]);
  const info = infoRes.status === "fulfilled" ? infoRes.value.data?.attributes : null;
  const pools = poolsRes.status === "fulfilled" ? poolsRes.value.data || [] : [];
  const chain = chainRes.status === "fulfilled" ? chainRes.value[mint] : null;
  const top = pools[0];
  let holders = null;
  if (deep && chain?.supply) {
    try {
      holders = await largestHolders(env, mint, chain.supply);
    } catch (e) {
      holders = null; // public RPC often rate-limits this call; the score does not depend on it
    }
  }
  const feed = (await env.KV.get("feed", "json")) || [];
  const clones = cloneCount(feed, info?.symbol, mint);
  const result = scoreToken({
    mint,
    clones,
    symbol: info?.symbol ?? null,
    info,
    chain,
    holders,
    pool: top?.attributes,
    poolAddress: top?.attributes?.address,
    knownPools: pools.map((p) => p.attributes.address),
  });
  result.token = {
    name: info?.name ?? null,
    symbol: info?.symbol ?? null,
    image: info?.image?.small ?? info?.image_url ?? null,
    program: chain?.program ?? null,
    holders: info?.holders?.count ?? null,
    gtScore: info?.gt_score ?? null,
  };
  result.market = top
    ? {
        pool: top.attributes.address,
        poolName: top.attributes.name,
        dex: top.relationships?.dex?.data?.id ?? null,
        liquidityUsd: Number(top.attributes.reserve_in_usd),
        volume24hUsd: Number(top.attributes.volume_usd?.h24 ?? 0),
        priceUsd: priceOfSubject(top, mint),
        priceChange24h: Number(top.attributes.price_change_percentage?.h24 ?? 0),
        ageHours: hoursSince(top.attributes.pool_created_at),
        poolCount: pools.length,
      }
    : null;
  result.holdersOnChain = holders;
  // Coingecko unreachable (e.g. 429) but the chain answered: score on the on-chain checks only, and say so.
  result.mode = info || top ? "full" : chain ? "onchain-only" : "none";
  if (result.mode === "onchain-only") {
    result.notice = {
      en: "Coingecko data is unavailable right now (for example a rate limit). This score uses on-chain checks only: mint and freeze authority and Token-2022 extensions. Liquidity, holders and trading are not scored yet.",
      vi: "Tạm thời chưa lấy được dữ liệu Coingecko (ví dụ do giới hạn lượt gọi). Điểm này chỉ dựa trên kiểm tra trên chuỗi: quyền đúc, quyền đóng băng và phần mở rộng Token-2022. Thanh khoản, người giữ và giao dịch chưa được chấm.",
    };
  }
  result.sources = {
    coingecko: { info: infoRes.status, pools: poolsRes.status, error: [infoRes, poolsRes].filter((r) => r.status === "rejected").map((r) => String(r.reason?.message || r.reason)) },
    solana: { mint: chainRes.status, holders: holders ? "fulfilled" : "skipped", error: chainRes.status === "rejected" ? String(chainRes.reason?.message || chainRes.reason) : undefined },
  };
  result.memo = memo && result.mode === "full" ? await writeMemo(env, result) : templateMemo(result);
  result.checkedAt = new Date().toISOString();
  result.attribution = "Data by Coingecko API";
  return result;
}

function priceOfSubject(pool, mint) {
  const a = pool.attributes;
  const baseMint = pool.relationships?.base_token?.data?.id?.replace(/^solana_/, "");
  return Number(baseMint === mint ? a.base_token_price_usd : a.quote_token_price_usd);
}

// ---------- Guard for other agents: allow / warn / block a buy ----------
export async function guard(env, mint, maxRisk = 59) {
  const r = await checkToken(env, mint, { deep: false, memo: false });
  // Fail closed: if the data could not be read, the trade is blocked.
  let verdict = r.band === "UNKNOWN" ? "block" : r.score > maxRisk ? "block" : r.score >= 30 ? "warn" : "allow";
  // Partial data never yields a clean "allow".
  if (r.mode === "onchain-only" && verdict === "allow") verdict = "warn";
  return {
    mint,
    verdict,
    score: r.score,
    band: r.band,
    maxRisk,
    mode: r.mode,
    reasons: r.flags.slice(0, 5).map((f) => ({ id: f.id, points: f.points, reason: f.en, value: f.value, source: f.source })).concat(r.mode === "onchain-only" ? [{ id: "partial_data", points: 0, reason: "Coingecko data unavailable; only on-chain checks ran.", source: "TailGuard" }] : []),
    liquidityUsd: r.market?.liquidityUsd ?? null,
    checkedAt: r.checkedAt,
    attribution: "Data by Coingecko API",
  };
}

// ---------- Wallet scan: score every token a wallet holds ----------
export async function scanWallet(env, owner) {
  if (!isSolanaAddress(owner)) throw new Error("not a Solana address");
  const { tokens, truncated } = await walletTokens(env, owner);
  const held = tokens.filter((t) => !STABLE_OR_NATIVE.has(t.mint));
  const limit = keyed(env) ? 15 : 4;
  const list = held.slice(0, limit);
  let decimals = {};
  try {
    const chain = await mintsOnChain(env, list.map((t) => t.mint));
    for (const [m, c] of Object.entries(chain)) decimals[m] = c?.decimals;
  } catch {}
  const out = [];
  for (const t of list) {
    const d = decimals[t.mint];
    const uiAmount = d != null ? Number(t.amountRaw) / 10 ** d : null;
    try {
      const r = await checkToken(env, t.mint, { deep: false, memo: false });
      out.push({ mint: t.mint, uiAmount, symbol: r.token.symbol, name: r.token.name, score: r.score, band: r.band, mode: r.mode, valueUsd: r.market?.priceUsd && uiAmount != null ? r.market.priceUsd * uiAmount : null, top: r.flags.slice(0, 3).map((f) => ({ en: f.en, vi: f.vi })) });
    } catch (e) {
      out.push({ mint: t.mint, uiAmount, error: String(e.message || e) });
    }
  }
  out.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  return {
    owner,
    tokensHeld: held.length,
    scanned: out.length,
    truncated,
    note: truncated ? "Very large wallet: only the first part of its token accounts was read." : undefined,
    results: out,
    attribution: "Data by Coingecko API",
  };
}

// ---------- Autonomous loop (cron) ----------
export async function runScan(env) {
  const t0 = Date.now();
  const log = { at: new Date().toISOString(), newScored: 0, rechecked: 0, errors: [] };
  const [feed, pending] = await Promise.all([kvGet(env, "feed", []), kvGet(env, "pending", [])]);
  const seen = new Set(pending.map((p) => p.pool));

  // 1) Discover new pools
  let fresh = [];
  try {
    const pages = keyed(env) ? [1, 2] : [1];
    for (const page of pages) {
      const j = await newPools(env, page);
      for (const p of j.data || []) {
        const mint = subjectOfPool(p);
        if (!mint || seen.has(p.attributes.address)) continue;
        seen.add(p.attributes.address);
        fresh.push({ p, mint, tok: includedToken(j, mint), dex: p.relationships?.dex?.data?.id });
      }
    }
  } catch (e) {
    log.errors.push(String(e.message || e));
  }
  fresh = fresh.slice(0, keyed(env) ? 20 : 3);

  // 2) Verify authorities on-chain for all of them in one RPC call
  let chain = {};
  try {
    chain = await mintsOnChain(env, [...new Set(fresh.map((f) => f.mint))]);
  } catch (e) {
    log.errors.push(String(e.message || e));
  }

  // 3) Enrich + score
  for (const f of fresh) {
    let info = null;
    try {
      info = (await tokenInfo(env, f.mint)).data?.attributes ?? null;
    } catch (e) {
      log.errors.push(String(e.message || e));
    }
    const sym = (f.tok?.symbol ?? info?.symbol ?? "").trim();
    const clones = cloneCount(feed, sym, f.mint);
    const r = scoreToken({ mint: f.mint, pool: f.p.attributes, poolAddress: f.p.attributes.address, info, chain: chain[f.mint], clones, symbol: sym });
    const entry = {
      pool: f.p.attributes.address,
      mint: f.mint,
      symbol: f.tok?.symbol ?? info?.symbol ?? "?",
      name: f.tok?.name ?? info?.name ?? "",
      dex: f.dex,
      createdAt: f.p.attributes.pool_created_at,
      liquidityUsd: Number(f.p.attributes.reserve_in_usd),
      priceUsd: priceOfSubject(f.p, f.mint),
      score: r.score,
      band: r.band,
      top: r.flags.slice(0, 3).map((x) => ({ id: x.id, en: x.en, vi: x.vi })),
      seenAt: new Date().toISOString(),
    };
    feed.unshift(entry);
    if (entry.band !== "UNKNOWN") pending.push({ pool: entry.pool, mint: entry.mint, symbol: entry.symbol, band: entry.band, score: entry.score, liq0: entry.liquidityUsd, price0: entry.priceUsd, t0: Date.now() });
    log.newScored++;
  }

  // 4) Track record: re-measure pools first seen >= 24h ago
  const due = pending.filter((p) => !p.done && p.band !== "UNKNOWN" && Date.now() - p.t0 >= RECHECK_AFTER_H * 36e5).slice(0, 30);
  if (due.length) {
    try {
      // Token-level price and total liquidity across ALL its pools, so a launchpad token that
      // graduated to a new pool is not counted as dead just because its first pool emptied.
      const mints = [...new Set(due.map((d) => d.mint))];
      const j = await tokenPrice(env, mints);
      const prices = j.data?.attributes?.token_prices || {};
      const reserves = j.data?.attributes?.total_reserve_in_usd || {};
      const outcomes = await kvGet(env, "outcomes", { byBand: {}, recent: [] });
      for (const d of due) {
        const price1 = prices[d.mint] != null ? Number(prices[d.mint]) : null;
        const liq1 = reserves[d.mint] != null ? Number(reserves[d.mint]) : null;
        const priceRatio = price1 != null && d.price0 > 0 ? price1 / d.price0 : null;
        const liqRatio = liq1 != null && d.liq0 > 0 ? liq1 / d.liq0 : null;
        const dead = price1 == null || !price1 || (priceRatio !== null && priceRatio <= 0.2) || (liqRatio !== null && liqRatio <= 0.2);
        d.done = true;
        const b = (outcomes.byBand[d.band] ||= { n: 0, dead: 0 });
        b.n++;
        if (dead) b.dead++;
        outcomes.recent.unshift({ pool: d.pool, symbol: d.symbol, band: d.band, score: d.score, liq0: d.liq0, liq1, price0: d.price0, price1, dead, measuredAt: new Date().toISOString() });
        outcomes.recent = outcomes.recent.slice(0, 150);
        log.rechecked++;
      }
      outcomes.updatedAt = new Date().toISOString();
      await env.KV.put("outcomes", JSON.stringify(outcomes));
    } catch (e) {
      log.errors.push(String(e.message || e));
    }
  }

  // When full, drop the NEWEST entries, never the oldest: the oldest are the ones about to reach 24h.
  const keep = pending.filter((p) => !p.done).slice(0, PENDING_MAX);
  await Promise.all([
    env.KV.put("feed", JSON.stringify(feed.slice(0, FEED_MAX))),
    env.KV.put("pending", JSON.stringify(keep)),
  ]);
  log.ms = Date.now() - t0;
  log.pending = keep.length;
  const runs = await kvGet(env, "runs", []);
  runs.unshift(log);
  await env.KV.put("runs", JSON.stringify(runs.slice(0, 50)));
  return log;
}

// Other mints with the same ticker seen by the agent in its recent feed.
function cloneCount(feed, symbol, mint) {
  if (!symbol) return 0;
  const k = symbol.toLowerCase();
  return new Set(feed.filter((x) => x.mint !== mint && (x.symbol || "").trim().toLowerCase() === k).map((x) => x.mint)).size;
}

export async function trackRecord(env) {
  const o = await kvGet(env, "outcomes", { byBand: {}, recent: [] });
  const rate = (b) => (b && b.n ? b.dead / b.n : null);
  return {
    definition: "A token counts as dead if, 24h after we first scored it, it has no price any more, or its price or its total liquidity across all pools fell 80% or more.",
    definitionVi: "Token tính là 'chết' nếu sau 24 giờ kể từ lúc chấm, không còn giá, hoặc giá hay tổng thanh khoản trên mọi pool giảm từ 80% trở lên.",
    bands: ["HIGH", "MEDIUM", "LOW"].map((band) => ({ band, measured: o.byBand[band]?.n || 0, dead: o.byBand[band]?.dead || 0, deadRate: rate(o.byBand[band]) })),
    recent: o.recent.slice(0, 40),
    updatedAt: o.updatedAt || null,
    attribution: "Data by Coingecko API",
  };
}

async function kvGet(env, key, dflt) {
  const v = await env.KV.get(key, "json");
  return v ?? dflt;
}

// ---------- Memo: the model only rewords facts; a number check rejects anything invented ----------
function templateMemo(r) {
  if (r.band === "UNKNOWN")
    return { en: "Not enough data to score this token right now. Treat it as unverified.", vi: "Chưa đủ dữ liệu để chấm token này. Hãy coi là chưa kiểm chứng.", by: "template" };
  const top = r.flags.slice(0, 3);
  if (r.mode === "onchain-only") {
    const n = r.token?.symbol || "This token";
    return {
      en: `${n}: on-chain checks only, risk ${r.score}/100 so far. ${top.length ? top.map((f) => f.en).join(" ") : "Mint and freeze authority are revoked and no risky Token-2022 extension was found."} Market and holder data still to come.`,
      vi: `${n}: mới kiểm trên chuỗi, rủi ro tạm tính ${r.score}/100. ${top.length ? top.map((f) => f.vi).join(" ") : "Đã khóa quyền đúc và đóng băng, không thấy phần mở rộng Token-2022 nguy hiểm."} Chưa có dữ liệu thị trường và người giữ.`,
      by: "template",
    };
  }
  const name = r.token?.symbol ? `${r.token.symbol}` : "This token";
  const en = top.length
    ? `${name}: risk ${r.score}/100 (${r.band}). ${top.map((f) => f.en).join(" ")}`
    : `${name}: risk ${r.score}/100 (${r.band}). No red flags found in the data we checked.`;
  const vi = top.length
    ? `${name}: rủi ro ${r.score}/100 (${bandVi(r.band)}). ${top.map((f) => f.vi).join(" ")}`
    : `${name}: rủi ro ${r.score}/100 (${bandVi(r.band)}). Không thấy cờ đỏ trong dữ liệu đã kiểm.`;
  return { en, vi, by: "template" };
}

export function bandVi(b) {
  return b === "HIGH" ? "CAO" : b === "MEDIUM" ? "TRUNG BÌNH" : b === "LOW" ? "THẤP" : "CHƯA RÕ";
}

const numbersIn = (s) => (String(s).match(/\d+(?:[.,]\d+)?/g) || []).map((x) => x.replace(",", "."));

const EN_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const VI_MODEL = "@cf/aisingapore/gemma-sea-lion-v4-27b-it"; // Southeast-Asian model, good Vietnamese

async function ask(env, model, system, facts) {
  const out = await env.AI.run(model, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: JSON.stringify(facts) },
    ],
    max_tokens: 220,
    temperature: 0.2,
  });
  return String(out.response ?? out.choices?.[0]?.message?.content ?? "").trim();
}

async function writeMemo(env, r) {
  const fallback = templateMemo(r);
  if (!env.AI || r.band === "UNKNOWN") return fallback;
  const cacheKey = `memo:${r.mint}:${r.score}`;
  const cached = await env.KV.get(cacheKey, "json");
  if (cached) return cached;
  const facts = {
    token: r.token?.symbol,
    score: r.score,
    band: r.band,
    red_flags: r.flags.map((f) => f.en),
    passed_checks: r.passed.map((p) => p.en),
    liquidity_usd: r.market ? Math.round(r.market.liquidityUsd) : null,
    pool_age_hours: r.market?.ageHours != null ? Number(r.market.ageHours.toFixed(1)) : null,
  };
  const allowed = new Set(numbersIn(JSON.stringify(facts)).concat(["10", "24", "100", "1", "2", "3", "0"]));
  const check = (t) => numbersIn(t).filter((n) => !allowed.has(n) && !allowed.has(String(Number(n))));
  const rule = "Use ONLY the facts given. Never add a number that is not in the facts. No advice to buy or sell. Plain words, at most 2 sentences.";
  const memo = { ...fallback, by: "template" };
  const notes = [];
  try {
    const [en, vi] = await Promise.all([
      ask(env, EN_MODEL, "You write a short risk note in English for a crypto trader. " + rule, facts),
      ask(env, VI_MODEL, "Bạn viết ghi chú rủi ro ngắn bằng tiếng Việt cho người giao dịch crypto. " + rule + " Answer in Vietnamese only.", facts),
    ]);
    const badEn = check(en), badVi = check(vi);
    if (en && !badEn.length) memo.en = en; else notes.push(`en rejected: ${badEn.join(",") || "empty"}`);
    if (vi && !badVi.length) memo.vi = vi; else notes.push(`vi rejected: ${badVi.join(",") || "empty"}`);
    memo.by = notes.length === 2 ? "template (model output failed the number check)" : "workers-ai + number check";
    if (notes.length) memo.rejected = notes.join("; ");
  } catch (e) {
    memo.rejected = String(e.message || e);
  }
  await env.KV.put(cacheKey, JSON.stringify(memo), { expirationTtl: 1800 });
  return memo;
}
