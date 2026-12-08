# TailGuard

**An agent that scores every new Solana pool for rug risk, checks Coingecko's data against the chain, and keeps a public record of how often it was right.**

Live: https://tailguard.cacanhsaigon246.workers.dev · MCP endpoint: `https://tailguard.cacanhsaigon246.workers.dev/mcp`

Built for *Long Tail* (Coingecko API × Superteam, AI Agents track), 1–15 Dec 2026. Everything here was written during the hackathon.

![Token report](docs/1-report.png)

| Copycat token, in Vietnamese | Wallet scan |
|---|---|
| ![Copycat](docs/3-copycat-vi.png) | ![Wallet](docs/2-wallet.png) |

## The problem

Thousands of Solana tokens launch every day. Most die within a day, and many are built to trap buyers: a live mint authority that prints new supply, a freeze authority that locks your tokens, a Token-2022 permanent delegate that can pull tokens out of your wallet, liquidity thin enough to drain. Traders and trading bots buy before anyone has looked.

TailGuard looks first. It is for:

- **people** who paste a mint (or connect a wallet) before buying a new token, in English or Vietnamese;
- **trading agents**, which call `guard_trade` before every buy and get `allow`, `warn` or `block` with reasons.

## What the agent does on its own

Every 5 minutes, with nobody asking (Cloudflare cron):

1. Pulls the newest Solana pools from Coingecko (`/onchain/networks/solana/new_pools`).
2. Reads every new token's mint account straight from Solana in one `getMultipleAccounts` call.
3. Pulls Coingecko token info (holders, top-10 share, developer holding, authorities, honeypot flag, GT score).
4. Scores each token 0–100 with fixed rules and stores it in the live feed.
5. **24 hours later it comes back to every token it scored** (`/onchain/simple/networks/solana/token_price`, price plus total liquidity across all pools) and records whether the token died (no price any more, or price or total liquidity down 80% or more). The home page shows the death rate for each risk band. That number is measured by the agent, not claimed by us.

## Why you can trust the answer

- **The score is deterministic.** Rules in [`src/score.js`](src/score.js), no model involved. Same data, same score. Unit tests in [`test/`](test/).
- **Every red flag carries its figure and its source**: the Coingecko endpoint or the Solana RPC call it came from, with a link a person can open.
- **Two sources, cross-checked.** Coingecko says whether mint/freeze authority is revoked; TailGuard reads the mint account on-chain too. If they disagree, the chain wins and the mismatch itself is flagged.
- **No data is not "safe".** If neither source answers, the token is `UNVERIFIED` and `guard_trade` returns `block` (fail closed).
- **The language model can't invent numbers.** The short memo (English by Llama 3.3 70B, Vietnamese by SEA-LION on Workers AI) is checked: if it contains any number that is not in the data, it is thrown away and a template sentence is used instead.

## Risk rules

| Signal | Points | Source |
|---|---|---|
| Token-2022 permanent delegate | +40 | Solana RPC |
| Honeypot flag | +40 | Coingecko token info |
| Mint authority live | +30 | Solana RPC (Coingecko as cross-check) |
| Freeze authority live | +25 | Solana RPC (Coingecko as cross-check) |
| Default account state = frozen (Token-2022) | +25 | Solana RPC |
| Transfer fee > 1% (Token-2022) | +10 / +25 | Solana RPC |
| ≥10 buys and 0 sells in the last hour | +20 | Coingecko pool |
| Developer holds >10% / >25% / >50% | +10 / +20 / +30 | Coingecko token info |
| Top 10 holders >30% / >50% | +7 / +15 | Coingecko token info |
| Liquidity < $20k / < $5k / < $1k | +8 / +15 / +25 | Coingecko pool |
| Transfer hook (Token-2022) | +15 | Solana RPC |
| Pool < 24h / < 1h old | +5 / +10 | Coingecko pool |
| Same ticker launched under 2+ / 4+ other new mints (copycats) | +10 / +15 | Coingecko new pools, agent memory |
| Community suspicious reports | +10 | Coingecko pool |
| Coingecko and chain disagree | +10 | both |
| One non-pool wallet holds >30% | +10 | Solana RPC |
| Fewer than 50 holders | +8 | Coingecko token info |
| GT score < 30 | +8 | Coingecko token info |
| 24h volume > 30× liquidity | +5 | Coingecko pool |
| No website or socials | +5 | Coingecko token info |

Score capped at 100. **HIGH** ≥ 60, **MEDIUM** 30–59, **LOW** < 30.

## How Coingecko API is used

| Endpoint | Used for |
|---|---|
| `/onchain/networks/solana/new_pools` | discovery: what the agent scores every 5 minutes |
| `/onchain/networks/solana/tokens/{mint}/info` | holders, top-10 share, developer holding, mint/freeze authority, honeypot, GT score, socials |
| `/onchain/networks/solana/tokens/{mint}/pools` | the token's main pool: liquidity, volume, age, buys/sells |
| `/onchain/simple/networks/solana/token_price/{mints}` | the 24h re-check that builds the track record (price + total liquidity across all pools, up to 30 tokens per call) |

"Data by Coingecko API" is shown on every screen with data and returned in every API response.

## How Solana is used

- `getMultipleAccounts` (jsonParsed): reads mint accounts on-chain to verify mint and freeze authority, and to read Token-2022 extensions (permanent delegate, transfer fee, transfer hook, default frozen state) that a price API does not score.
- `getTokenLargestAccounts`: largest holders straight from the chain, with pool vaults told apart from wallets.
- `getTokenAccountsByOwner`: **wallet scan**. Connect Phantom / Solflare / Backpack (or paste an address) and every long-tail token you hold is scored, riskiest first.

## For agents

```bash
# Pre-trade check: allow / warn / block
curl https://tailguard.cacanhsaigon246.workers.dev/api/guard/<mint>?max_risk=59

# Full report
curl https://tailguard.cacanhsaigon246.workers.dev/api/check/<mint>
```

MCP (Streamable HTTP, JSON): tools `check_token`, `guard_trade`, `scan_wallet`, `latest_pools`, `track_record`.

```bash
curl -X POST https://tailguard.cacanhsaigon246.workers.dev/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"guard_trade","arguments":{"mint":"<mint>"}}}'
```

Add it to Claude Code, Cursor or any MCP client as a remote HTTP server at `/mcp`.

## Run it yourself

Needs Node 20+ and a free Cloudflare account.

```bash
git clone https://github.com/cacanhsaigon246-blip/tailguard && cd tailguard
npm install
cp .env.example .dev.vars        # add your Coingecko key (optional: works keyless at a low rate)
npx wrangler kv namespace create tailguard   # put the id in wrangler.toml
npm test                          # scoring rules
npm run dev                       # http://localhost:8787 ; trigger the agent: curl localhost:8787/__scheduled
```

Deploy: `npx wrangler secret put COINGECKO_API_KEY`, optionally `SOLANA_RPC` (a personal RPC such as a Helius free key, needed for largest holders and wallet scan), then `npm run deploy`.

Without a key, Coingecko onchain calls go to GeckoTerminal's keyless public API, so the project runs with no sign-up, at a low rate limit.

## Files

```
src/index.js      routes + cron entry
src/agent.js      the agent loop, token check, guard, wallet scan, memo with number check
src/score.js      the rules
src/coingecko.js  Coingecko API client
src/solana.js     Solana RPC reads
src/mcp.js        MCP server
src/ui.html       the page (EN / VI)
```

## Limits

- Rules catch the common traps, not all of them. A LOW score is not a promise.
- The 24h re-check measures the token across all its pools, so a launchpad token that moved to a new pool is not counted as dead.
- Not financial advice.

License: MIT
