// One Vercel Function behind every API path (vercel.json rewrites):
//   /v1/*       Ledger Wallet Swap provider API, payloads signed with the production key
//   /test/v1/*  the same API signed with the test key (Ledger Wallet "Exchange in Test Partner Mode")
//   /app/*      the Discover Live App's order and status calls
//   /exchange/v1/*  the exchange-provider API for wallets and exchange aggregators (served as /api/exchange/v1/*)
//   /health, /.well-known/ledger-swap-keys
import { ApiError } from "../lib/units.js";
import * as exchange from "../lib/exchange.js";
import { ExchangeError } from "../lib/exchange-errors.js";
import { keyFrom, partnerFor } from "../lib/partner-keys.js";
import { appOrder, currencies, pairs, publicKeys, quote, status, swapFixed, swapFloat } from "../lib/provider.js";
import { CURRENCIES } from "../lib/currencies.js";
import { FEE_BPS, RAIL } from "../lib/rail.js";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-api-key, x-changenow-api-key, authorization",
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS } });

async function readBody(req) {
  if (req.method !== "POST") return {};
  const t = (await req.text()).trim();
  if (!t) return {};
  try { const b = JSON.parse(t); if (b && typeof b === "object" && !Array.isArray(b)) return b; } catch { /* fallthrough */ }
  throw new ApiError(400, "INVALID_BODY", "body must be a JSON object");
}

/** /exchange/v1/*: ChangeNOW-style paths plus aliases; a partner key (optional except for reporting) names the partner. */
export async function exchangeRoute(method, rest, query, body, headers = {}, deps = {}) {
  const partner = partnerFor(keyFrom(headers, query));
  const d = { ...deps, partner };
  const p = rest.replace(/^\/+|\/+$/g, "");
  if (method === "GET") {
    if (p === "") return exchange.index();
    if (p === "currencies") return exchange.currencies(query);
    if (p === "pairs" || p === "available-pairs") return exchange.pairs(query);
    if (p === "limits" || p === "min-amount" || p === "range") return exchange.limits(query, d);
    if (p === "estimate" || p === "estimated-amount") return exchange.estimate(query, d);
    if (p === "exchange/by-id" || p === "exchange") return exchange.status(query.id, d);
    const m = /^exchanges?\/([^/]+)$/.exec(p);
    if (m) return exchange.status(decodeURIComponent(m[1]), d);
    if (p === "transactions") return exchange.transactions(query, d);
  }
  if (method === "POST" && (p === "exchange" || p === "exchanges")) return exchange.create(body, d);
  throw new ExchangeError(404, [{ code: "NOT_FOUND", message: `no route for ${method} /api/exchange/v1/${p}` }]);
}

export async function route(method, path, query, body, headers = {}) {
  const p = path.replace(/^\/+|\/+$/g, "");
  if (p === "exchange/v1" || p.startsWith("exchange/v1/")) return exchangeRoute(method, p.slice("exchange/v1".length), query, body, headers);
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
    const r = await route(req.method, path, query, await readBody(req), req.headers);
    return json(r.body, r.status);
  } catch (e) {
    if (e instanceof ExchangeError) return json(e.body(), e.status);
    if (e instanceof ApiError) return json({ messageKey: e.messageKey, message: e.message, ...(e.additionalFields ? { additionalFields: e.additionalFields } : {}) }, e.status);
    console.error("qstate-ledger:", e?.stack ?? e);
    return json({ messageKey: "INTERNAL_ERROR", message: String(e?.message ?? e).slice(0, 300) }, 500);
  }
}

export const GET = handle;
export const POST = handle;
export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
