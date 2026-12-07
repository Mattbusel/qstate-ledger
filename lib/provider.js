// Ledger Wallet Swap provider API (spec: https://developers.ledger.com/exchange/openapi/swap-provider-openapi.yml) and
// the two endpoints the Discover Live App uses. Every swap is a Relay deposit-address order created through the qstate
// swap rail: floating rate, non-custodial, Tensorust's 0.85% integrator fee inside the quoted output.
import { CURRENCIES, currency, ledgerItem, routable } from "./currencies.js";
import { ApiError, fromBase, toBase } from "./units.js";
import { FEE_BPS, RAIL, railDeposit, railStatus, relayQuote } from "./rail.js";
import { encodeNewTransactionResponse, privateKeyFromHex, publicKeyHex, signPayload, swapMessage } from "./payload.js";

const MIN_USD = Number(process.env.LEDGER_MIN_USD ?? 10);
const EXPIRE_MS = 24 * 3600 * 1000;
export const SLIPPAGE = { defaultSlippage: "0.01", minSlippage: "0.005", maxSlippage: "0.03" };

export const DISCLOSURE =
  `Tensorust LLC charges ${(FEE_BPS / 100).toFixed(2)}% of each swap through Relay's app-fee parameter; it is already inside the quoted amount. ` +
  "The rate floats: the deposit converts at the price when it arrives. Neither Tensorust nor Ledger holds the funds: the deposit address belongs to Relay's protocol, " +
  "Relay's solver delivers to your payout address, and a deposit that cannot be filled is refunded to your refund address. Addresses are screened against the OFAC SDN list.";

// Per-ticker bounds for /pairs (about $10 to $250k); /quote checks the live USD value and Relay's own limits.
const LIMITS = { BTC: ["0.00015", "2.5"], WBTC: ["0.00015", "2.5"], ETH: ["0.004", "80"], SOL: ["0.08", "1500"], BNB: ["0.02", "350"], POL: ["60", "1000000"], AVAX: ["0.6", "9000"], USDC: ["10", "250000"], USDT: ["10", "250000"], DAI: ["10", "250000"] };

function need(c, field) {
  const x = currency(c);
  if (!x) throw new ApiError(404, field === "from" || field === "currencyFrom" ? "CURRENCY_FROM_NOT_FOUND_ERROR" : "CURRENCY_TO_NOT_FOUND_ERROR", `unknown ${field} currency "${c}"`);
  return x;
}

function pair(body) {
  const from = need(body.from ?? body.currencyFrom, body.from != null ? "from" : "currencyFrom");
  const to = need(body.to ?? body.currencyTo, body.to != null ? "to" : "currencyTo");
  if (from.id === to.id) throw new ApiError(404, "SWAP_PAIR_NOT_FOUND_ERROR", "from and to are the same currency");
  if (!routable(from, to)) throw new ApiError(404, "SWAP_PAIR_NOT_FOUND_ERROR", `${from.ticker} on ${from.blockchain} to ${to.ticker} on ${to.blockchain} is not offered (deposit addresses accept major tokens only)`);
  return { from, to };
}

/** Fee in output units for a net output: out = gross * (1 - bps), fee = gross * bps. */
export const feeInOutput = (outBase) => (BigInt(outBase) * BigInt(FEE_BPS)) / BigInt(10000 - FEE_BPS);

function netFeeInOutput(j) {
  try {
    const out = BigInt(j.details.currencyOut.amount);
    const outUsd = Number(j.details.currencyOut.amountUsd);
    // Relay v3 reports fees in the origin currency with a signed "usd" value; execution = solver gas and fill costs.
    const exec = j.fees?.execution ?? j.fees?.relayer ?? j.fees?.gas;
    const execUsd = Math.abs(Number(exec?.usd ?? exec?.amountUsd ?? 0));
    if (!(outUsd > 0) || !(execUsd > 0)) return 0n;
    return (out * BigInt(Math.round(execUsd * 1e6))) / BigInt(Math.round(outUsd * 1e6));
  } catch { return 0n; }
}

export function currencies(query = {}) {
  const limit = Math.max(1, Math.min(500, Number(query.limit) || 500));
  const start = Math.max(0, Number(query.cursor) || 0);
  const page = CURRENCIES.slice(start, start + limit).map(ledgerItem);
  const next = start + limit < CURRENCIES.length ? String(start + limit) : null;
  return { status: 200, body: { currencies: page, next_cursor: next } };
}

export function pairs(query = {}) {
  const all = [];
  for (const a of CURRENCIES) for (const b of CURRENCIES) {
    if (!routable(a, b)) continue;
    const [min, max] = LIMITS[a.ticker] ?? ["0", "0"];
    all.push({ from: a.id, to: b.id, tradeMethod: ["float"], minSwapAmount: min, maxSwapAmount: max });
  }
  const limit = Math.max(1, Math.min(1000, Number(query.limit) || 1000));
  const start = Math.max(0, Number(query.cursor) || 0);
  return { status: 200, body: { pairs: all.slice(start, start + limit), next_cursor: start + limit < all.length ? String(start + limit) : null } };
}

export async function quote(body, deps = {}) {
  const { from, to } = pair(body);
  const amountBase = toBase(body.amount, from.decimals);
  const j = await relayQuote(from, to, amountBase, deps);
  const inUsd = Number(j.details?.currencyIn?.amountUsd);
  if (inUsd > 0 && inUsd < MIN_USD) {
    const minBase = (amountBase * BigInt(Math.ceil(MIN_USD * 1e6))) / BigInt(Math.max(1, Math.floor(inUsd * 1e6))) + 1n;
    throw new ApiError(400, "FROM_CURRENCY_MINIMUM_AMOUNT_ERROR", `minimum swap is about $${MIN_USD}`, { minRequiredAmount: fromBase(minBase, from.decimals), maxRequiredAmount: (LIMITS[from.ticker] ?? [])[1] });
  }
  const out = BigInt(j.details.currencyOut.amount);
  return {
    status: 200,
    body: {
      amount: String(body.amount),
      amountTo: fromBase(out, to.decimals),
      providerFees: fromBase(feeInOutput(out), to.decimals),
      referralFees: "0",
      payoutNetworkFees: fromBase(netFeeInOutput(j), to.decimals),
      tradeMethod: "float",
      expiry: new Date(Date.now() + 120_000).toISOString(),
      ...SLIPPAGE,
      route: "relay-deposit-address",
      feeBps: FEE_BPS,
    },
  };
}

function signer(env) {
  const hex = env === "test" ? process.env.LEDGER_SWAP_TEST_PRIVATE_KEY : process.env.LEDGER_SWAP_PROD_PRIVATE_KEY;
  if (!hex) throw new ApiError(503, "NOT_CONFIGURED", `the ${env} payload signing key is not set on this deployment`);
  return privateKeyFromHex(hex);
}

export function publicKeys() {
  const out = {};
  for (const env of ["prod", "test"]) {
    try { out[env] = { curve: "secp256k1", publicKey: publicKeyHex(signer(env)) }; } catch { out[env] = null; }
  }
  return out;
}

const swapIdOf = (requestId, t = Date.now()) => `${requestId}_${t.toString(36)}`;
function parseSwapId(id) {
  const s = String(id ?? "").trim();
  const m = /^(.+)_([0-9a-z]{6,10})$/.exec(s);
  return m ? { requestId: m[1], createdAt: parseInt(m[2], 36) } : { requestId: s, createdAt: null };
}

/** POST /swap/float: create the deposit address, then sign the payload the Exchange app shows on the signer. */
export async function swapFloat(body, env = "prod", deps = {}) {
  const { from, to } = pair({ currencyFrom: body.currencyFrom, currencyTo: body.currencyTo });
  for (const f of ["refundAddress", "payoutAddress", "payloadCurrencyFrom", "payloadCurrencyTo", "nonce"]) {
    if (!body[f]) throw new ApiError(400, "MISSING_FIELD", `${f} is required`);
  }
  const amountBase = toBase(body.amount, from.decimals);
  const key = signer(env); // fail before creating anything if the deployment cannot sign
  const dep = await railDeposit({ from, to, amountBase, payoutAddress: body.payoutAddress, refundAddress: body.refundAddress, partner: process.env.LEDGER_PARTNER_ID, ...deps });
  const out = BigInt(dep.buy?.amount ?? 0);
  if (out <= 0n) throw new ApiError(400, "NO_DEPOSIT_WALLET_ERROR", "the deposit route returned no output amount");
  const msg = swapMessage({
    payinAddress: dep.deposit.address,
    refundAddress: body.refundAddress, refundExtraId: body.refundAddressExtraId,
    payoutAddress: body.payoutAddress, payoutExtraId: body.payoutAddressExtraId,
    currencyFrom: body.payloadCurrencyFrom, currencyTo: body.payloadCurrencyTo,
    amountToProvider: amountBase, amountToWallet: out, nonceHex: body.nonce,
  });
  const providerSig = signPayload(encodeNewTransactionResponse(msg), key);
  return {
    status: 200,
    body: {
      swapId: swapIdOf(dep.request_id),
      payinAddress: dep.deposit.address,
      createdAt: new Date().toISOString(),
      providerFees: fromBase(feeInOutput(out), to.decimals),
      referralFees: "0",
      payoutNetworkFees: "0",
      providerSig,
    },
  };
}

export function swapFixed() {
  throw new ApiError(404, "SWAP_QUOTE_NOT_FOUND_ERROR", "qstate swap offers floating-rate quotes only (deposit-address routes); use /swap/float");
}

const STATUS = { success: "FINISHED", refund: "REFUNDED", refunded: "REFUNDED", failure: "UNKNOWN" };

function railToCurrency(chain, token) {
  const native = ["0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "btc", "So11111111111111111111111111111111111111112", "native"];
  return CURRENCIES.find((c) => c.chain === chain && (native.includes(token) ? c.type === "coin" : String(c.token).toLowerCase() === String(token).toLowerCase())) ?? null;
}

/** GET /status?swapId=...: Ledger's status vocabulary from the rail's record of the deposit address. */
export async function status(query, deps = {}) {
  const { requestId, createdAt } = parseSwapId(query.swapId);
  if (!requestId) throw new ApiError(400, "MISSING_FIELD", "swapId is required");
  const r = await railStatus(requestId, deps);
  const to = railToCurrency(r.dest_chain, r.buy_token);
  const d = (r.deposits ?? [])[0];
  let st = "PENDING";
  if (d) st = STATUS[d.status] ?? "PENDING";
  else if (createdAt && Date.now() - createdAt > EXPIRE_MS) st = "EXPIRED";
  const out = d?.buy_amount ? BigInt(d.buy_amount) : 0n;
  return {
    status: 200,
    body: {
      status: st,
      amount: to ? fromBase(out, to.decimals) : String(out),
      payinTransactionId: d?.in_tx ?? "",
      payoutTransactionId: d?.out_tx ?? "",
      providerFees: to && out > 0n ? fromBase(feeInOutput(out), to.decimals) : "0",
      referralFees: "0",
      payoutNetworkFees: "0",
      ...(d?.receipt ? { pqReceipt: d.receipt } : {}),
      rail: `${RAIL}/api/swap/deposit?address=${r.address}`,
    },
  };
}

/** Live App: create a deposit order (no device payload: the user signs a plain transfer through the Wallet API). */
export async function appOrder(body, deps = {}) {
  const { from, to } = pair(body);
  if (!body.refundAddress || !body.payoutAddress) throw new ApiError(400, "MISSING_FIELD", "refundAddress and payoutAddress are required");
  const amountBase = toBase(body.amount, from.decimals);
  const dep = await railDeposit({ from, to, amountBase, payoutAddress: body.payoutAddress, refundAddress: body.refundAddress, partner: process.env.LEDGER_PARTNER_ID, ...deps });
  const out = BigInt(dep.buy?.amount ?? 0);
  return {
    status: 201,
    body: {
      swapId: swapIdOf(dep.request_id),
      depositAddress: dep.deposit.address,
      sendBase: amountBase.toString(),
      send: fromBase(amountBase, from.decimals),
      receive: fromBase(out, to.decimals),
      receiveMin: dep.buy?.min_amount ? fromBase(BigInt(dep.buy.min_amount), to.decimals) : null,
      fee: { bps: FEE_BPS, percent: `${(FEE_BPS / 100).toFixed(2)}%`, inOutput: fromBase(feeInOutput(out), to.decimals) },
      timeEstimateSeconds: dep.time_estimate_s ?? null,
      disclosure: DISCLOSURE,
    },
  };
}
