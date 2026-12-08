// Minimal MCP server (Streamable HTTP, JSON responses) so any agent can call TailGuard as a tool.
import { checkToken, guard, scanWallet, trackRecord } from "./agent.js";

const TOOLS = [
  {
    name: "check_token",
    description: "Risk report for a Solana token mint: 0-100 score, red flags with the figure and source behind each, market data. Data by Coingecko API, verified against Solana RPC.",
    inputSchema: { type: "object", properties: { mint: { type: "string", description: "Solana token mint address" } }, required: ["mint"] },
  },
  {
    name: "guard_trade",
    description: "Ask before buying a Solana token. Returns allow / warn / block with reasons. Use it as a pre-trade check in trading agents.",
    inputSchema: { type: "object", properties: { mint: { type: "string" }, max_risk: { type: "number", description: "Block above this score (default 59)" } }, required: ["mint"] },
  },
  {
    name: "scan_wallet",
    description: "Score every long-tail token a Solana wallet holds, riskiest first.",
    inputSchema: { type: "object", properties: { owner: { type: "string", description: "Solana wallet address" } }, required: ["owner"] },
  },
  {
    name: "latest_pools",
    description: "Newest Solana pools the agent scored on its own, with risk band and top reasons.",
    inputSchema: { type: "object", properties: { band: { type: "string", enum: ["HIGH", "MEDIUM", "LOW"] }, limit: { type: "number" } } },
  },
  {
    name: "track_record",
    description: "How often tokens in each risk band were dead 24h after scoring. Measured, not claimed.",
    inputSchema: { type: "object", properties: {} },
  },
];

async function callTool(env, name, args = {}) {
  switch (name) {
    case "check_token": {
      const r = await checkToken(env, args.mint, { deep: true, memo: false });
      delete r.holdersOnChain;
      return r;
    }
    case "guard_trade":
      return guard(env, args.mint, args.max_risk ?? 59);
    case "scan_wallet":
      return scanWallet(env, args.owner);
    case "latest_pools": {
      const feed = (await env.KV.get("feed", "json")) || [];
      return feed.filter((f) => !args.band || f.band === args.band).slice(0, Math.min(args.limit || 20, 80));
    }
    case "track_record":
      return trackRecord(env);
    default:
      throw Object.assign(new Error(`unknown tool ${name}`), { code: -32601 });
  }
}

export async function handleMcp(request, env) {
  if (request.method === "GET") return new Response("TailGuard MCP endpoint. POST JSON-RPC 2.0 here.", { status: 405, headers: { allow: "POST" } });
  let msg;
  try {
    msg = await request.json();
  } catch {
    return rpcResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  const batch = Array.isArray(msg) ? msg : [msg];
  const out = [];
  for (const m of batch) {
    if (m.id === undefined) continue; // notification
    try {
      out.push({ jsonrpc: "2.0", id: m.id, result: await dispatch(env, m) });
    } catch (e) {
      out.push({ jsonrpc: "2.0", id: m.id, error: { code: e.code || -32000, message: String(e.message || e) } });
    }
  }
  if (!out.length) return new Response(null, { status: 202 });
  return rpcResponse(Array.isArray(msg) ? out : out[0]);
}

async function dispatch(env, m) {
  switch (m.method) {
    case "initialize":
      return { protocolVersion: m.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tailguard", version: "0.1.0" } };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const data = await callTool(env, m.params?.name, m.params?.arguments);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    }
    default:
      throw Object.assign(new Error(`method not found: ${m.method}`), { code: -32601 });
  }
}

function rpcResponse(body) {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
}
