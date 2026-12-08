// Deterministic risk score. Same inputs -> same score; the language model never sets the number.
// Every flag carries the figure that triggered it and where that figure came from.

const num = (x) => (x === null || x === undefined || x === "" ? null : Number(x));
const usd = (x) => (x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}k` : `$${x.toFixed(0)}`);
const pct = (x) => `${Number(x).toFixed(1)}%`;

function cgYes(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  const s = String(v).toLowerCase();
  if (s === "no" || s === "false") return false;
  if (s === "unknown") return null;
  return true; // "yes" or an address
}

export function hoursSince(iso, now = Date.now()) {
  return iso ? (now - Date.parse(iso)) / 36e5 : null;
}

/**
 * @param {object} p
 * @param {string} p.mint
 * @param {object} [p.pool]   pool attributes (Coingecko onchain)
 * @param {string} [p.poolAddress]
 * @param {object} [p.info]   token info attributes (Coingecko onchain)
 * @param {object} [p.chain]  parsed mint account from Solana RPC
 * @param {Array}  [p.holders] largest holders from Solana RPC
 */
export function scoreToken({ mint, pool, poolAddress, info, chain, holders, knownPools = [], clones = 0, symbol = null, now = Date.now() }) {
  const poolSet = new Set(knownPools);
  const flags = [];
  const passed = [];
  const gt = poolAddress ? `https://www.geckoterminal.com/solana/pools/${poolAddress}` : `https://www.geckoterminal.com/solana/tokens/${mint}`;
  const cgInfo = { source: "Coingecko API", endpoint: `/onchain/networks/solana/tokens/${mint}/info`, link: gt };
  const cgPool = poolAddress ? { source: "Coingecko API", endpoint: `/onchain/networks/solana/pools/${poolAddress}`, link: gt } : cgInfo;
  const rpc = { source: "Solana RPC", endpoint: "getAccountInfo (jsonParsed)", link: `https://explorer.solana.com/address/${mint}` };

  const add = (id, points, en, vi, value, src) => flags.push({ id, points, en, vi, value, ...src });
  const ok = (id, en, vi, value, src) => passed.push({ id, en, vi, value, ...src });

  // --- Authorities: chain is the ground truth, Coingecko is the cross-check ---
  const cgMint = cgYes(info?.mint_authority);
  const cgFreeze = cgYes(info?.freeze_authority);
  const chainMint = chain ? chain.mintAuthority !== null : null;
  const chainFreeze = chain ? chain.freezeAuthority !== null : null;
  const mintLive = chainMint ?? cgMint;
  const freezeLive = chainFreeze ?? cgFreeze;

  if (mintLive) add("mint_authority", 30, "Mint authority is still live: the creator can print more tokens and dilute holders.", "Quyền đúc token vẫn còn: người tạo có thể in thêm token, làm loãng giá trị của người giữ.", chain?.mintAuthority || "yes", chainMint !== null ? rpc : cgInfo);
  else if (mintLive === false) ok("mint_authority", "Mint authority revoked.", "Đã khóa quyền đúc thêm.", "none", chainMint !== null ? rpc : cgInfo);

  if (freezeLive) add("freeze_authority", 25, "Freeze authority is live: the creator can freeze your tokens so you cannot sell.", "Quyền đóng băng vẫn còn: người tạo có thể khóa token trong ví bạn, bạn không bán được.", chain?.freezeAuthority || "yes", chainFreeze !== null ? rpc : cgInfo);
  else if (freezeLive === false) ok("freeze_authority", "Freeze authority revoked.", "Đã khóa quyền đóng băng.", "none", chainFreeze !== null ? rpc : cgInfo);

  if (chain && info && ((cgMint !== null && cgMint !== chainMint) || (cgFreeze !== null && cgFreeze !== chainFreeze)))
    add("source_mismatch", 10, "Coingecko and the chain disagree on authorities (authority changed recently?). The chain value is used.", "Coingecko và dữ liệu chuỗi khối lệch nhau về quyền (có thể vừa đổi). Đang dùng số liệu chuỗi khối.", `coingecko mint=${info.mint_authority}, freeze=${info.freeze_authority}`, rpc);

  // --- Token-2022 extensions: Solana-native traps Coingecko does not score ---
  const ext = chain?.extensions || {};
  if (ext.permanentDelegate && ext.permanentDelegate.delegate)
    add("permanent_delegate", 40, "Token-2022 permanent delegate: one address can move or burn tokens from any wallet.", "Token-2022 có 'người ủy quyền vĩnh viễn': một địa chỉ có thể rút hoặc đốt token khỏi mọi ví.", ext.permanentDelegate.delegate, rpc);
  const feeBps = num(ext.transferFeeConfig?.newerTransferFee?.transferFeeBasisPoints);
  if (feeBps !== null && feeBps > 100)
    add("transfer_fee", feeBps >= 1000 ? 25 : 10, `Token-2022 transfer fee of ${(feeBps / 100).toFixed(2)}% on every transfer.`, `Token-2022 thu phí ${(feeBps / 100).toFixed(2)}% mỗi lần chuyển.`, `${feeBps} bps`, rpc);
  if (ext.transferHook && ext.transferHook.programId)
    add("transfer_hook", 15, "Token-2022 transfer hook: a custom program runs on every transfer and can block sells.", "Token-2022 có 'transfer hook': một chương trình riêng chạy mỗi lần chuyển, có thể chặn bán.", ext.transferHook.programId, rpc);
  if (ext.defaultAccountState?.accountState === "frozen")
    add("default_frozen", 25, "New token accounts start frozen by default.", "Tài khoản token mới bị đóng băng sẵn.", "frozen", rpc);

  // --- Honeypot / community signals ---
  if (cgYes(info?.is_honeypot) === true) add("honeypot", 40, "Flagged as a honeypot (buys work, sells fail).", "Bị gắn cờ honeypot: mua được nhưng không bán được.", String(info.is_honeypot), cgInfo);
  const sus = num(pool?.community_sus_report);
  if (sus && sus > 0) add("community_reports", 10, `${sus} community suspicious report(s) on GeckoTerminal.`, `${sus} báo cáo nghi ngờ từ cộng đồng GeckoTerminal.`, sus, cgPool);

  // --- Holder concentration ---
  const top10 = num(info?.holders?.distribution_percentage?.top_10);
  if (top10 !== null) {
    if (top10 > 50) add("top10", 15, `Top 10 holders own ${pct(top10)} of supply.`, `10 ví lớn nhất nắm ${pct(top10)} tổng cung.`, pct(top10), cgInfo);
    else if (top10 > 30) add("top10", 7, `Top 10 holders own ${pct(top10)} of supply.`, `10 ví lớn nhất nắm ${pct(top10)} tổng cung.`, pct(top10), cgInfo);
    else ok("top10", `Top 10 holders own ${pct(top10)}.`, `10 ví lớn nhất nắm ${pct(top10)}.`, pct(top10), cgInfo);
  }
  const dev = num(info?.developer_holding_percentage);
  if (dev !== null && dev > 10) add("dev_holding", dev > 50 ? 30 : dev > 25 ? 20 : 10, `Developer wallet still holds ${pct(dev)}.`, `Ví nhà phát triển còn giữ ${pct(dev)}.`, pct(dev), cgInfo);
  const holderCount = num(info?.holders?.count);
  if (holderCount !== null && holderCount < 50) add("few_holders", 8, `Only ${holderCount} holders.`, `Chỉ có ${holderCount} người giữ.`, holderCount, cgInfo);

  // --- Liquidity, age, trading pattern ---
  const liq = num(pool?.reserve_in_usd);
  if (liq !== null) {
    if (liq < 1000) add("thin_liquidity", 25, `Liquidity is only ${usd(liq)}: there is almost nothing to sell into.`, `Thanh khoản chỉ ${usd(liq)}: gần như không có chỗ để bán ra.`, usd(liq), cgPool);
    else if (liq < 5000) add("thin_liquidity", 15, `Liquidity is only ${usd(liq)}: a small sell moves the price a lot, and it is easy to pull.`, `Thanh khoản chỉ ${usd(liq)}: bán ít cũng làm giá sập, và dễ bị rút.`, usd(liq), cgPool);
    else if (liq < 20000) add("thin_liquidity", 8, `Liquidity is ${usd(liq)}.`, `Thanh khoản ${usd(liq)}.`, usd(liq), cgPool);
    else ok("liquidity", `Liquidity ${usd(liq)}.`, `Thanh khoản ${usd(liq)}.`, usd(liq), cgPool);
  }
  const age = hoursSince(pool?.pool_created_at, now);
  if (age !== null) {
    if (age < 1) add("very_new", 10, `Pool is ${Math.max(1, Math.round(age * 60))} minute${Math.round(age * 60) > 1 ? "s" : ""} old.`, `Pool mới tạo ${Math.max(1, Math.round(age * 60))} phút.`, `${Math.round(age * 60)} min`, cgPool);
    else if (age < 24) add("new", 5, `Pool is ${age.toFixed(1)} hours old.`, `Pool mới tạo ${age.toFixed(1)} giờ.`, `${age.toFixed(1)} h`, cgPool);
  }
  const h1 = pool?.transactions?.h1;
  if (h1 && h1.buys >= 10 && h1.sells === 0)
    add("no_sells", 20, `${h1.buys} buys and zero sells in the last hour: sells may be blocked.`, `${h1.buys} lệnh mua, không có lệnh bán nào trong 1 giờ: có thể bị chặn bán.`, `${h1.buys}/0`, cgPool);
  const vol = num(pool?.volume_usd?.h24);
  if (vol !== null && liq && liq > 0 && vol / liq > 30)
    add("wash_volume", 5, `24h volume is ${(vol / liq).toFixed(0)}x liquidity: possible wash trading.`, `Khối lượng 24h gấp ${(vol / liq).toFixed(0)} lần thanh khoản: có thể giao dịch ảo.`, `${(vol / liq).toFixed(0)}x`, cgPool);

  // --- Copycat launches: same ticker launched again and again under new mints ---
  if (clones >= 2)
    add("copycat", clones >= 4 ? 15 : 10, `${clones} other new tokens with the ticker ${symbol} were launched in the past hour or so. Copycat launches are a common trap.`, `${clones} token mới khác cùng ký hiệu ${symbol} vừa ra mắt trong khoảng một giờ qua. Token nhái là bẫy phổ biến.`, `${clones} clones`, { source: "Coingecko API", endpoint: "/onchain/networks/solana/new_pools", link: "https://www.geckoterminal.com/solana/pools?sort=-pool_created_at" });

  // --- Trust score and disclosure ---
  const gts = num(info?.gt_score);
  if (gts !== null && gts < 30) add("low_gt_score", 8, `GeckoTerminal trust score is ${gts.toFixed(0)}/100.`, `Điểm tin cậy GeckoTerminal ${gts.toFixed(0)}/100.`, gts.toFixed(0), cgInfo);
  if (info && !(info.websites?.length || info.twitter_handle || info.telegram_handle))
    add("no_socials", 5, "No website or social links on record.", "Không có web hay mạng xã hội nào.", "none", cgInfo);

  // --- Largest holders straight from the chain (cross-check) ---
  if (holders?.length) {
    const top = holders[0];
    if (top.share !== null && top.share > 0.3 && top.owner && !POOL_OWNERS.has(top.owner) && !poolSet.has(top.owner))
      add("whale_onchain", 10, `One wallet holds ${pct(top.share * 100)} of supply (on-chain).`, `Một ví nắm ${pct(top.share * 100)} tổng cung (đọc trực tiếp trên chuỗi).`, top.owner, { source: "Solana RPC", endpoint: "getTokenLargestAccounts", link: `https://explorer.solana.com/address/${top.owner}` });
  }

  const raw = flags.reduce((s, f) => s + f.points, 0);
  // No data is not "safe". Without token info AND an on-chain read we refuse to call it LOW.
  if (!info && !chain) {
    return { mint, score: null, band: "UNKNOWN", flags, passed, dataComplete: false };
  }
  const score = Math.min(100, raw);
  const band = score >= 60 ? "HIGH" : score >= 30 ? "MEDIUM" : "LOW";
  flags.sort((a, b) => b.points - a.points);
  return { mint, score, band, flags, passed, dataComplete: !!(info && (chain || info.mint_authority !== undefined)) };
}

// Known AMM / launchpad authorities that own pool vaults (not real holders).
const POOL_OWNERS = new Set([
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", // Raydium AMM v4 authority
  "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL", // Raydium CPMM authority
]);
