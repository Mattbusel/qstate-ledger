// One Vercel Function behind every API path (vercel.json rewrites):
//   /v1/*       Ledger Wallet Swap provider API, payloads signed with the production key
//   /test/v1/*  the same API signed with the test key (Ledger Wallet "Exchange in Test Partner Mode")
//   /app/*      the Discover Live App's order and status calls
//   /health, /.well-known/ledger-swap-keys
import { ApiError } from "../lib/units.js";
import { appOrder, currencies, pairs, publicKeys, quote, status, swapFixed, swapFloat } from "../lib/provider.js";
import { CURRENCIES } from "../lib/currencies.js";
import { FEE_BPS, RAIL } from "../lib/rail.js";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-api-key, authorization",
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS } });

async function readBody(req) {
  if (req.method !== "POST") return {};
  const t = (await req.text()).trim();
  if (!t) return {};
  try { const b = JSON.parse(t); if (b && typeof b === "object" && !Array.isArray(b)) return b; } catch { /* fallthrough */ }
  throw new ApiError(400, "INVALID_BODY", "body must be a JSON object");
}

export async function route(method, path, query, body) {
  const p = path.replace(/^\/+|\/+$/g, "");
  let env = "prod", rest = p;
  if (p.startsWith("test/v1/")) { env = "test"; rest = p.slice(8); }
  else if (p.startsWith("v1/")) rest = p.slice(3);
  else if (p.startsWith("app/")) { env = "app"; rest = p.slice(4); }

  if (p === "health" || p === "") return { status: 200, body: { ok: true, service: "qstate-ledger", fee_bps: FEE_BPS, rail: RAIL, currencies: CURRENCIES.length } };
  if (p === ".well-known/ledger-swap-keys") return { status: 200, body: { provider: "qstate swap (Tensorust LLC)", signature: "ECDSA-SHA256 over '.' + base64url(protobuf), base64url(r||s) (SWAP_NG)", keys: publicKeys() } };

  if (env === "app") {
    if (rest === "order" && method === "POST") return appOrder(body);
    if (rest === "status" && method === "GET") return status(query);
    if (rest === "quote" && method === "POST") return quote(body);
    if (rest === "currencies" && method === "GET") return currencies(query);
  } else {
    if (rest === "currencies" && method === "GET") return currencies(query);
    if (rest === "pairs" && method === "GET") return pairs(query);
    if (rest === "quote" && method === "POST") return quote(body);
    if (rest === "swap/float" && method === "POST") return swapFloat(body, env);
    if (rest === "swap/fixed" && method === "POST") return swapFixed(body);
    if (rest === "status" && method === "GET") return status(query);
  }
  throw new ApiError(404, "NOT_FOUND", `no route for ${method} /${p}`);
}

async function handle(req) {
  try {
    const u = new URL(req.url);
    const path = u.searchParams.get("__path") ?? u.pathname;
    u.searchParams.delete("__path");
    const query = Object.fromEntries(u.searchParams.entries());
    const r = await route(req.method, path, query, await readBody(req));
    return json(r.body, r.status);
  } catch (e) {
    if (e instanceof ApiError) return json({ messageKey: e.messageKey, message: e.message, ...(e.additionalFields ? { additionalFields: e.additionalFields } : {}) }, e.status);
    console.error("qstate-ledger:", e?.stack ?? e);
    return json({ messageKey: "INTERNAL_ERROR", message: String(e?.message ?? e).slice(0, 300) }, 500);
  }
}

export const GET = handle;
export const POST = handle;
export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
