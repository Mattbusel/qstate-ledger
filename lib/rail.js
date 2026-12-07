// The two services behind every Ledger swap:
//   - Relay (https://api.relay.link) prices a deposit-address route for /quote. Same body the rail sends, same 0.85% app
//     fee to the same Tensorust wallet, so the quoted output matches what the deposit address delivers. Quotes use
//     Tensorust-controlled placeholder addresses because Ledger's /quote carries no user address; nothing is deposited.
//   - The qstate swap rail (https://qstate.tensorust.com) creates the real deposit address at /swap time. The rail screens
//     the payout and refund addresses against the OFAC SDN list, records the swap, and issues a post-quantum receipt for
//     every filled deposit. Neither service holds user funds: the deposit address belongs to Relay's protocol, Relay's
//     solver delivers to the payout address, and failed deposits are refunded to the refund address.
import { ApiError } from "./units.js";
import { kindOf } from "./currencies.js";

export const RAIL = (process.env.QSTATE_RAIL_URL ?? "https://qstate.tensorust.com").replace(/\/$/, "");
export const FEE_BPS = Number(process.env.QSWAP_FEE_BPS ?? 85);
const RELAY = "https://api.relay.link";

// Tensorust addresses used only to price quotes (ops EVM wallet, Solana fee wallet, a P2WPKH address of the ops key, and
// the Tron address of the ops key: same secp256k1 key, 0x41 + the EVM address bytes in base58check).
export const PLACEHOLDER = {
  evm: "0xb19c8FB898Cb41d20A7fC6c5319472CE27EF12B2",
  solana: "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw8CLSKcqQjEF",
  bitcoin: "bc1qnaxajr8t42370mamx257kuxfq4z8w4j9hwqqnl",
  tron: "TSALA6Cf94XgJhkgXnZ2fFbjFgE2JGZP5a",
};
export const FEE_WALLET = process.env.QSWAP_FEE_RECIPIENT_OPS ?? PLACEHOLDER.evm;

const RELAY_CHAIN = { bitcoin: 8253038, solana: 792703809, tron: 728126428, ethereum: 1, base: 8453, arbitrum: 42161, optimism: 10, polygon: 137, bsc: 56, avalanche: 43114, linea: 59144 };
const RELAY_NATIVE = { bitcoin: "bc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqmql8k8", solana: "11111111111111111111111111111111", tron: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb", evm: "0x0000000000000000000000000000000000000000" };

export function relayCurrency(c) {
  if (c.type === "token") return c.contract;
  return RELAY_NATIVE[kindOf(c)];
}

async function fetchJson(url, { method = "GET", body, headers = {}, timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { method, headers: { "content-type": "application/json", "user-agent": "qstate-ledger/0.1 (+https://ledger.tensorust.com)", ...headers }, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { ok: r.ok, status: r.status, json };
  } catch (e) {
    throw new ApiError(502, "UPSTREAM_UNAVAILABLE", `upstream ${new URL(url).host} did not answer: ${e?.name === "AbortError" ? "timeout" : e?.message ?? e}`);
  } finally {
    clearTimeout(t);
  }
}

// Ledger Wallet asks every provider for a quote while the user types; identical requests within a few seconds share one
// Relay call (Relay's default App budget is 50 quotes per minute).
const CACHE = new Map();
const CACHE_MS = 15000;

/** Relay deposit-address quote for `amountBase` of `from` delivered as `to`, Tensorust's fee included. With
 * tradeType EXACT_OUTPUT, `amountBase` is the amount of `to` delivered and Relay prices the input. */
export async function relayQuote(from, to, amountBase, { fetchImpl, key = process.env.RELAY_API_KEY, cache = !fetchImpl, tradeType = "EXACT_INPUT" } = {}) {
  if (!key) throw new ApiError(503, "NOT_CONFIGURED", "RELAY_API_KEY is not set on this deployment");
  const ck = `${from.id}>${to.id}>${amountBase}>${tradeType}`;
  const hit = cache && CACHE.get(ck);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.j;
  const user = PLACEHOLDER[kindOf(from)];
  const body = {
    user, recipient: PLACEHOLDER[kindOf(to)], refundTo: user,
    originChainId: RELAY_CHAIN[from.chain], destinationChainId: RELAY_CHAIN[to.chain],
    originCurrency: relayCurrency(from), destinationCurrency: relayCurrency(to),
    amount: amountBase.toString(), tradeType,
    useDepositAddress: true, strict: true,
    appFees: [{ recipient: FEE_WALLET, fee: String(FEE_BPS) }],
    referrer: "tensorust.com",
  };
  const r = await fetchJson(`${RELAY}/quote/v3`, { method: "POST", body, headers: { "x-api-key": key }, timeoutMs: 4000, fetchImpl });
  if (!r.ok || !r.json?.details?.currencyOut?.amount) {
    const code = r.json?.errorCode ?? "";
    const msg = r.json?.message ?? `HTTP ${r.status}`;
    const fail = (status, key, text) => Object.assign(new ApiError(status, key, text), { upstream: { status: r.status, errorCode: code, errorData: r.json?.errorData ?? null } });
    if (r.status === 429 || /try again later|RATE_LIMIT/i.test(`${code} ${msg}`)) throw fail(503, "SERVICE_BUSY", "quote service busy, retry shortly");
    if (/AMOUNT_TOO_LOW|INSUFFICIENT_FUNDS_FOR_FEES|too low|USER_RECIPIENT_MISMATCH_FEES/i.test(`${code} ${msg}`)) throw fail(400, "FROM_CURRENCY_MINIMUM_AMOUNT_ERROR", `amount too low for this route: ${msg}`);
    if (/INSUFFICIENT_LIQUIDITY|AMOUNT_TOO_HIGH|too high|MAX/i.test(`${code} ${msg}`)) throw fail(400, "FROM_CURRENCY_MAXIMUM_AMOUNT_ERROR", `amount too high for this route: ${msg}`);
    if (/NO_SWAP_ROUTES|ROUTE|UNSUPPORTED|INVALID_(INPUT|OUTPUT)_CURRENCY/i.test(`${code} ${msg}`)) throw fail(404, "SWAP_PAIR_NOT_FOUND_ERROR", `pair not available: ${msg}`);
    throw fail(r.status >= 500 ? 502 : 404, r.status >= 500 ? "UPSTREAM_UNAVAILABLE" : "SWAP_PAIR_NOT_FOUND_ERROR", `Relay: ${msg}`);
  }
  if (cache) {
    if (CACHE.size > 500) CACHE.clear();
    CACHE.set(ck, { t: Date.now(), j: r.json });
  }
  return r.json;
}

/** Create the deposit address on the qstate swap rail (OFAC screening, record, receipts). */
export async function railDeposit({ from, to, amountBase, buyAmountBase, payoutAddress, refundAddress, partner, fetchImpl }) {
  const body = {
    chain: from.chain, sell_token: from.type === "coin" ? "native" : from.token,
    dest_chain: to.chain, buy_token: to.type === "coin" ? "native" : to.token,
    recipient: payoutAddress, refund_to: refundAddress,
    // buy_amount: an exact-output (invoice) address that expects exactly deposit.amount and delivers exactly this much.
    ...(buyAmountBase != null ? { buy_amount: buyAmountBase.toString() } : { sell_amount: amountBase.toString() }),
    single_use: true,
    ...(partner ? { partner } : {}),
  };
  const r = await fetchJson(`${RAIL}/api/swap/deposit`, { method: "POST", body, timeoutMs: 25000, fetchImpl });
  if (r.status === 451) throw new ApiError(451, "REGION_RESTRICTED_ERROR", r.json?.error ?? "address blocked by sanctions screening");
  if (!r.ok || !r.json?.deposit?.address) {
    const msg = r.json?.error ?? `HTTP ${r.status}`;
    if (r.status === 501) throw new ApiError(400, "NO_DEPOSIT_WALLET_ERROR", `deposit addresses unavailable: ${msg}`);
    if (/too low|minimum|INSUFFICIENT/i.test(msg)) throw new ApiError(400, "FROM_CURRENCY_MINIMUM_AMOUNT_ERROR", msg);
    if (r.status === 400 || r.status === 422) throw new ApiError(400, "NO_DEPOSIT_WALLET_ERROR", msg);
    throw new ApiError(502, "NO_DEPOSIT_WALLET_ERROR", `qstate swap rail: ${msg}`);
  }
  return r.json;
}

/** Deposit status from the rail, by Relay request id (our swapId). */
export async function railStatus(swapId, { fetchImpl } = {}) {
  const r = await fetchJson(`${RAIL}/api/swap/deposit?request_id=${encodeURIComponent(swapId)}`, { timeoutMs: 15000, fetchImpl });
  if (r.status === 404 || (r.status === 400 && /required|not created/i.test(r.json?.error ?? ""))) throw new ApiError(404, "TRANSACTION_NOT_FOUND", `Provider error: Transaction with id ${swapId} does not exist.`);
  if (!r.ok) throw new ApiError(502, "UPSTREAM_UNAVAILABLE", `qstate swap rail: ${r.json?.error ?? `HTTP ${r.status}`}`);
  return r.json;
}
