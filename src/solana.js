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
// Big wallets (pool authorities, exchanges) own 100k+ token accounts. We ask for a 72-byte slice
// of each account (mint + owner + amount), read the response as a stream, stop at a byte cap and
// return what we got, marked truncated. Memory stays flat whatever the wallet size.
const WALLET_BYTES_CAP = 3_000_000;
const ACCOUNT_DATA_RE = /"data":\["([A-Za-z0-9+/=]+)","base64"\]/g;

async function rpcCapped(env, method, params, cap) {
  const res = await fetch(env.SOLANA_RPC || DEFAULT_RPC, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "TailGuard/0.1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`solana rpc ${method} http ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
    if (text.length > cap) {
      truncated = true;
      await reader.cancel();
      break;
    }
  }
  if (!truncated && text.includes('"error"') && !text.includes('"result"')) {
    const j = JSON.parse(text);
    throw new Error(`solana rpc ${method}: ${j.error?.message}`);
  }
  return { text, truncated };
}

export async function walletTokens(env, owner) {
  const byMint = new Map();
  let truncated = false;
  for (const programId of [TOKEN_PROGRAM, TOKEN_2022]) {
    const r = await rpcCapped(env, "getTokenAccountsByOwner", [owner, { programId }, { encoding: "base64", dataSlice: { offset: 0, length: 72 } }], WALLET_BYTES_CAP);
    truncated ||= r.truncated;
    for (const m of r.text.matchAll(ACCOUNT_DATA_RE)) {
      const b = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
      if (b.length < 72) continue;
      let amount = 0n;
      for (let i = 71; i >= 64; i--) amount = (amount << 8n) | BigInt(b[i]);
      if (amount === 0n) continue;
      const mint = base58(b.subarray(0, 32));
      const prev = byMint.get(mint);
      byMint.set(mint, { mint, amountRaw: (prev ? prev.amountRaw : 0n) + amount, program: programId === TOKEN_2022 ? "token-2022" : "spl-token" });
    }
  }
  return { tokens: [...byMint.values()], truncated };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes) {
  let n = 0n;
  for (const x of bytes) n = (n << 8n) | BigInt(x);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const x of bytes) {
    if (x !== 0) break;
    out = "1" + out;
  }
  return out;
}

export function isSolanaAddress(s) {
  return typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
}
