// Direct Solana RPC reads, used to verify Coingecko's flags against the chain itself.
// The Solana Foundation RPC blocks Cloudflare IPs; PublicNode serves account reads for free.
// Indexed calls (largest holders, wallet balances) need a personal RPC in SOLANA_RPC (e.g. Helius free tier).
const DEFAULT_RPC = "https://solana-rpc.publicnode.com";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

async function rpc(env, method, params) {
  const res = await fetch(env.SOLANA_RPC || DEFAULT_RPC, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "TailGuard/0.1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`solana rpc ${method} http ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(`solana rpc ${method}: ${j.error.message}`);
  return j.result;
}

function parseMint(acc) {
  if (!acc) return null;
  const info = acc.data?.parsed?.info;
  if (!info) return null;
  const ext = {};
  for (const e of info.extensions || []) ext[e.extension] = e.state || true;
  return {
    program: acc.owner === TOKEN_2022 ? "token-2022" : acc.owner === TOKEN_PROGRAM ? "spl-token" : acc.owner,
    mintAuthority: info.mintAuthority ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    supply: info.supply,
    decimals: info.decimals,
    extensions: ext,
  };
}

// One RPC call for up to 100 mints.
export async function mintsOnChain(env, mints) {
  if (!mints.length) return {};
  const result = await rpc(env, "getMultipleAccounts", [mints, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const out = {};
  mints.forEach((m, i) => (out[m] = parseMint(result.value[i])));
  return out;
}

// Largest token accounts (top 20). Owner lookup tells wallets apart from pool vaults.
export async function largestHolders(env, mint, supplyRaw) {
  const res = await rpc(env, "getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  const top = res.value.slice(0, 10);
  const accs = await rpc(env, "getMultipleAccounts", [top.map((t) => t.address), { encoding: "jsonParsed" }]);
  const supply = Number(supplyRaw || 0);
  return top.map((t, i) => {
    const owner = accs.value[i]?.data?.parsed?.info?.owner || null;
    return {
      tokenAccount: t.address,
      owner,
      share: supply ? Number(t.amount) / supply : null,
    };
  });
}

// SPL + Token-2022 balances of a wallet (non-zero only).
export async function walletTokens(env, owner) {
  const out = [];
  for (const programId of [TOKEN_PROGRAM, TOKEN_2022]) {
    const res = await rpc(env, "getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed" }]);
    for (const a of res.value) {
      const info = a.account.data.parsed.info;
      const amt = info.tokenAmount;
      if (Number(amt.amount) > 0) out.push({ mint: info.mint, uiAmount: amt.uiAmount, program: programId === TOKEN_2022 ? "token-2022" : "spl-token" });
    }
  }
  return out;
}

export function isSolanaAddress(s) {
  return typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
}
