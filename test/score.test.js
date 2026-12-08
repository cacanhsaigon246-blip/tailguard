import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreToken } from "../src/score.js";

const now = Date.parse("2026-12-08T12:00:00Z");
const mint = "4Eb3oaPfAztMg2zrHuuvAJi53brHwoBf8mBAi5HYpump";

test("no data at all is UNKNOWN, never LOW", () => {
  const r = scoreToken({ mint, now });
  assert.equal(r.band, "UNKNOWN");
  assert.equal(r.score, null);
});

test("revoked authorities, deep liquidity, spread holders -> LOW", () => {
  const r = scoreToken({
    mint, now,
    chain: { mintAuthority: null, freezeAuthority: null, extensions: {} },
    info: { mint_authority: "no", freeze_authority: "no", holders: { count: 5000, distribution_percentage: { top_10: "18" } }, gt_score: 70, websites: ["https://x.org"] },
    pool: { reserve_in_usd: "250000", pool_created_at: "2026-11-01T00:00:00Z", transactions: { h1: { buys: 40, sells: 35 } }, volume_usd: { h24: "90000" } },
  });
  assert.equal(r.band, "LOW");
  assert.equal(r.flags.length, 0);
});

test("the chain overrides Coingecko and the mismatch is reported", () => {
  const r = scoreToken({
    mint, now,
    chain: { mintAuthority: "Auth1111111111111111111111111111111111111111", freezeAuthority: null, extensions: {} },
    info: { mint_authority: "no", freeze_authority: "no" },
  });
  const ids = r.flags.map((f) => f.id);
  assert.ok(ids.includes("mint_authority"));
  assert.ok(ids.includes("source_mismatch"));
  assert.equal(r.flags.find((f) => f.id === "mint_authority").source, "Solana RPC");
});

test("Token-2022 permanent delegate + freeze + no sells -> HIGH", () => {
  const r = scoreToken({
    mint, now,
    chain: { mintAuthority: null, freezeAuthority: "F111111111111111111111111111111111111111111", extensions: { permanentDelegate: { delegate: "D111111111111111111111111111111111111111111" } } },
    pool: { reserve_in_usd: "3000", pool_created_at: "2026-12-08T11:40:00Z", transactions: { h1: { buys: 25, sells: 0 } } },
  });
  assert.equal(r.band, "HIGH");
  assert.equal(r.score, 100);
  assert.equal(r.flags[0].id, "permanent_delegate");
});

test("every flag names its source and a link", () => {
  const r = scoreToken({
    mint, now,
    chain: { mintAuthority: "A111111111111111111111111111111111111111111", freezeAuthority: null, extensions: {} },
    info: { holders: { count: 12, distribution_percentage: { top_10: "71" } }, developer_holding_percentage: "30", gt_score: 10 },
    pool: { reserve_in_usd: "900", pool_created_at: "2026-12-08T11:50:00Z", community_sus_report: 2 },
    poolAddress: "DyjeUSQsKsFfhUCMiD8WuF3N6rnXkXFVfVZnkxRCrF2k",
  });
  for (const f of r.flags) {
    assert.ok(f.source && f.link && f.endpoint, f.id);
    assert.ok(f.en && f.vi, f.id);
  }
});

test("copycat tickers are flagged", () => {
  const r = scoreToken({ mint, now, chain: { mintAuthority: null, freezeAuthority: null, extensions: {} }, clones: 4, symbol: "CDICK" });
  assert.ok(r.flags.some((f) => f.id === "copycat" && f.points === 15));
});
