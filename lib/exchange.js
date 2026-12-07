// qstate swap exchange-provider API (/api/exchange/v1): the instant-exchange shape wallets and exchange aggregators
// integrate (currencies, limits, estimate, create exchange -> deposit address + id, status by id, partner reporting).
// Parameter and field names follow ChangeNOW API v2 (fromCurrency/fromNetwork, fromAmount/toAmount, address,
// refundAddress, type direct|reverse, payinAddress, status vocabulary), so an existing ChangeNOW-style client maps
// over with few changes. Native integer amounts (…Base, strings) are returned next to every display amount, EVM
// assets are also addressable by numeric chainId + contract address, and errors come back all at once with codes.
//
// Every exchange is a single-use Relay deposit address created through the qstate swap rail
// (https://qstate.tensorust.com/api/swap/deposit): floating rate, non-custodial, OFAC-screened payout and refund
// addresses, Tensorust's 0.85% fee inside the quoted output, a post-quantum receipt for every filled deposit.
import { EXCHANGE_CURRENCIES, NO_ROUTE, kindOf, routable } from "./currencies.js";
import { ApiError, fromBase } from "./units.js";
import { FEE_BPS, RAIL, railDeposit, railStatus, relayQuote } from "./rail.js";
import { ADDRESS_FORMATS, normalizeAddress } from "./addresses.js";
import { ExchangeError, statusFor } from "./exchange-errors.js";
import { neonStore } from "./store.js";

export const PUBLIC_BASE = (process.env.EXCHANGE_PUBLIC_URL ?? "https://exchange.tensorust.com").replace(/\/$/, "");
export const API_BASE = `${PUBLIC_BASE}/api/exchange/v1`;
const MIN_USD = Number(process.env.EXCHANGE_MIN_USD ?? 10);
const MIN_USD_BTC = Number(process.env.EXCHANGE_MIN_USD_BTC ?? 25);
const MAX_USD = Number(process.env.EXCHANGE_MAX_USD ?? 250000);
const EXPIRE_MS = 24 * 3600 * 1000;

// ChangeNOW-style network codes per rail chain, and the other names each network is accepted under.
const NET = { bitcoin: "btc", ethereum: "eth", base: "base", arbitrum: "arbitrum", optimism: "op", polygon: "matic", bsc: "bsc", avalanche: "avaxc", linea: "linea", solana: "sol", tron: "trx" };
const NET_NAME = { bitcoin: "Bitcoin", ethereum: "Ethereum", base: "Base", arbitrum: "Arbitrum One", optimism: "OP Mainnet", polygon: "Polygon PoS", bsc: "BNB Smart Chain", avalanche: "Avalanche C-Chain", linea: "Linea", solana: "Solana", tron: "Tron" };
const EVM_ID = { ethereum: 1, base: 8453, arbitrum: 42161, optimism: 10, polygon: 137, bsc: 56, avalanche: 43114, linea: 59144 };
const NET_ALIAS = {
  btc: "bitcoin", bitcoin: "bitcoin",
  eth: "ethereum", ethereum: "ethereum", erc20: "ethereum", mainnet: "ethereum",
  base: "base",
  arbitrum: "arbitrum", arb: "arbitrum", "arbitrum-one": "arbitrum", arbitrumone: "arbitrum",
  op: "optimism", optimism: "optimism",
  matic: "polygon", polygon: "polygon", pol: "polygon",
  bsc: "bsc", bnb: "bsc", bep20: "bsc",
  avaxc: "avalanche", avalanche: "avalanche", avax: "avalanche", cchain: "avalanche", avalanche_c_chain: "avalanche",
  linea: "linea",
  sol: "solana", solana: "solana", spl: "solana",
  trx: "tron", tron: "tron", trc20: "tron",
  ...Object.fromEntries(Object.entries(EVM_ID).map(([k, v]) => [String(v), k])),
};
const NAMES = { BTC: "Bitcoin", ETH: "Ethereum", USDC: "USD Coin", USDT: "Tether USD", DAI: "Dai", WBTC: "Wrapped Bitcoin", POL: "Polygon", BNB: "BNB", AVAX: "Avalanche", SOL: "Solana", TRX: "TRON" };
// About $500 of each asset: the probe amount /limits prices a route with (only needs to sit inside Relay's bounds).
const REF = { BTC: "0.005", WBTC: "0.005", ETH: "0.15", SOL: "3", BNB: "0.6", POL: "2000", AVAX: "20", TRX: "2000", USDC: "500", USDT: "500", DAI: "500" };
// Comprehensive US sanctions programs (OFAC): countries and ISO 3166-2 regions refused when a partner sends them.
const EMBARGOED = new Set(["CU", "IR", "KP", "SY", "UA-43", "UA-40", "UA-14", "UA-09"]);

const tk = (c) => c.ticker.toLowerCase();
const net = (c) => NET[c.chain];
// One-word tickers in the ChangeNOW style: a chain's own coin is its plain ticker, everything else gets a network suffix
// (usdterc20, usdttrc20, usdcbase, etharb). The ticker + network suffix form (usdttrx, ethop) is accepted too.
const SUFFIX = { ethereum: "erc20", tron: "trc20", bsc: "bsc", solana: "sol", polygon: "matic", arbitrum: "arb", base: "base", optimism: "op", linea: "linea", avalanche: "avaxc" };
const HOME = { bitcoin: "btc", ethereum: "eth", solana: "sol", tron: "trx", bsc: "bnb", avalanche: "avax", polygon: "pol" };
const legacy = (c) => (c.type === "coin" && HOME[c.chain] === tk(c) ? tk(c) : `${tk(c)}${SUFFIX[c.chain]}`);
const isEvm = (c) => kindOf(c) === "evm";
const sameToken = (c, contract) => (isEvm(c) || /^0x/i.test(contract) ? String(c.contract).toLowerCase() === String(contract).toLowerCase() : c.contract === contract);
const minUsdFor = (from, to) => (from.chain === "bitcoin" || to.chain === "bitcoin" ? MIN_USD_BTC : MIN_USD);
const num = (base, decimals) => Number(fromBase(base, decimals));

export function currencyItem(c) {
  return {
    ticker: tk(c), name: NAMES[c.ticker] ?? c.ticker, network: net(c), networkName: NET_NAME[c.chain], legacyTicker: legacy(c),
    id: c.id, isToken: c.type === "token", tokenContract: c.contract ?? null, evmChainId: EVM_ID[c.chain] ?? null, decimals: c.decimals,
    send: c.origin !== false, receive: true, rateTypes: ["float"], supportsFixedRate: false, addressFormat: kindOf(c),
  };
}

// ------------------------------------------------------------------ inputs

function present(v) { return v != null && String(v).trim() !== ""; }

/** One side of the pair from: an id ("base/erc20/usd_coin"), ticker + network ("usdc" + "base"), a legacy ticker
 * ("usdcbase"), or network/chainId + contract address. Pushes CURRENCY_UNSUPPORTED and returns null when unknown. */
export function resolveAsset(p, side, errors) {
  const id = p[side], ticker = p[`${side}Currency`], network = p[`${side}Network`] ?? p[`${side}ChainId`];
  const contract = p[`${side}Contract`] ?? p[`${side}TokenAddress`] ?? p[`${side}TokenContract`];
  const unsupported = (why) => { errors.push({ code: "CURRENCY_UNSUPPORTED", side, message: why }); return null; };
  let chain = null;
  if (present(network)) {
    chain = NET_ALIAS[String(network).trim().toLowerCase()] ?? null;
    if (!chain) return unsupported(`${side} network "${network}" is not offered (networks: ${Object.values(NET).join(", ")}; EVM chainIds: ${Object.values(EVM_ID).join(", ")})`);
  }
  let found = null;
  if (present(contract) && !/^(native|null|0x0{40}|0xe{40})$/i.test(String(contract).trim())) {
    const ct = String(contract).trim();
    found = EXCHANGE_CURRENCIES.find((c) => c.type === "token" && (!chain || c.chain === chain) && sameToken(c, ct)) ?? null;
    if (!found) return unsupported(`${side} token ${ct}${chain ? ` on ${NET_NAME[chain]}` : ""} is not offered`);
  } else if (present(id)) {
    const s = String(id).trim();
    found = EXCHANGE_CURRENCIES.find((c) => c.id === s.toLowerCase() || c.id === s) ?? null;
    if (!found && !present(ticker)) {
      // ChangeNOW clients often pass a ticker in from/to: try it as ticker (+ network) or legacy ticker.
      return resolveAsset({ [`${side}Currency`]: s, [`${side}Network`]: network }, side, errors);
    }
    if (!found) return unsupported(`${side} currency "${s}" is not offered`);
  } else if (present(ticker)) {
    const t = String(ticker).trim().toLowerCase();
    if (chain) found = EXCHANGE_CURRENCIES.find((c) => c.chain === chain && tk(c) === t) ?? null;
    else {
      found = EXCHANGE_CURRENCIES.find((c) => legacy(c) === t || `${tk(c)}${net(c)}` === t) ?? null;
      if (!found) {
        const natives = EXCHANGE_CURRENCIES.filter((c) => tk(c) === t);
        if (natives.length === 1) found = natives[0];
        else if (natives.length > 1) return unsupported(`${side}Currency "${t}" exists on several networks (${natives.map(net).join(", ")}): send ${side}Network`);
      }
    }
    if (!found) return unsupported(`${side} currency "${t}"${chain ? ` on ${NET_NAME[chain]}` : ""} is not offered`);
  } else if (chain) {
    found = EXCHANGE_CURRENCIES.find((c) => c.chain === chain && c.type === "coin") ?? null;
    if (!found) return unsupported(`no native asset offered on ${NET_NAME[chain]}`);
  } else {
    errors.push({ code: "MISSING_FIELD", field: `${side}Currency`, message: `${side}Currency (+ ${side}Network) or ${side} (asset id) is required` });
    return null;
  }
  if (chain && found.chain !== chain) return unsupported(`${side} asset ${found.id} is not on network ${network}`);
  return found;
}

/** Decimal amount (string or number, exponent notation allowed) -> base units, truncated to the asset's decimals. */
export function displayToBase(v, decimals) {
  const s = typeof v === "number" ? (Number.isFinite(v) ? v.toString() : "") : String(v ?? "").trim();
  const m = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m || (m[1] === "" && !m[2])) return null;
  if (Math.abs(Number(m[3] ?? 0)) > 100) return null;
  // Shift the decimal point by the exponent over the raw digits, then truncate to the asset's decimals.
  const intLen = m[1].length + Number(m[3] ?? 0);
  const all = m[1] + (m[2] ?? "");
  let intPart, fracPart;
  if (intLen <= 0) { intPart = "0"; fracPart = "0".repeat(-intLen) + all; }
  else if (intLen >= all.length) { intPart = all + "0".repeat(intLen - all.length); fracPart = ""; }
  else { intPart = all.slice(0, intLen); fracPart = all.slice(intLen); }
  const base = BigInt((intPart || "0") + fracPart.slice(0, decimals).padEnd(decimals, "0"));
  return base;
}

function amountOf(p, side, asset, errors) {
  if (!asset) return null;
  const native = p[`${side}AmountBase`];
  const display = p[`${side}Amount`];
  let v = null;
  if (present(native)) v = /^\d{1,78}$/.test(String(native).trim()) ? BigInt(String(native).trim()) : null;
  else if (present(display)) v = displayToBase(display, asset.decimals);
  else return undefined;
  if (v == null || v <= 0n) { errors.push({ code: "AMOUNT_INVALID", field: present(native) ? `${side}AmountBase` : `${side}Amount`, message: `${side} amount must be a positive number${present(native) ? " of base units" : ""}` }); return null; }
  return v;
}

function checkRegion(p, errors) {
  const cc = String(p.countryCode ?? p.userCountry ?? "").trim().toUpperCase();
  const st = String(p.stateCode ?? p.regionCode ?? "").trim().toUpperCase();
  if (!cc) return;
  const region = st.includes("-") ? st : st ? `${cc}-${st}` : "";
  if (EMBARGOED.has(cc) || (region && EMBARGOED.has(region))) errors.push({ code: "REGION_UNSUPPORTED", message: "this service is not available in the user's region (US sanctions)" });
}

function checkRate(p, errors) {
  const rt = String(p.rateType ?? p.flow ?? "float").trim().toLowerCase();
  if (!["float", "floating", "standard", ""].includes(rt)) errors.push({ code: "RATE_TYPE_UNSUPPORTED", rateTypes: ["float"], message: "only floating-rate exchanges are offered (rateType: float, flow: standard)" });
}

/** Pair + amount + type from estimate/create parameters; every problem collected, thrown together. */
function parseOrder(p, errors) {
  const from = resolveAsset(p, "from", errors);
  const to = resolveAsset(p, "to", errors);
  if (from && to) {
    if (from.id === to.id) errors.push({ code: "PAIR_UNSUPPORTED", message: "from and to are the same asset" });
    else if (from.origin === false) errors.push({ code: "PAIR_UNSUPPORTED", side: "from", message: `${tk(from)} on ${NET_NAME[from.chain]} is offered as an output only (deposit addresses accept major assets)` });
    else if (!routable(from, to) || NO_ROUTE.has(`${from.id}>${to.id}`)) errors.push({ code: "PAIR_UNSUPPORTED", message: `${tk(from)} (${net(from)}) to ${tk(to)} (${net(to)}) has no route` });
  }
  checkRate(p, errors);
  checkRegion(p, errors);
  const wantsReverse = String(p.type ?? "").toLowerCase() === "reverse" || (!present(p.fromAmount) && !present(p.fromAmountBase) && (present(p.toAmount) || present(p.toAmountBase)));
  const type = wantsReverse ? "reverse" : "direct";
  const amount = type === "reverse" ? amountOf(p, "to", to, errors) : amountOf(p, "from", from, errors);
  if (amount === undefined) errors.push({ code: "AMOUNT_INVALID", field: type === "reverse" ? "toAmount" : "fromAmount", message: "fromAmount (or toAmount with type=reverse) is required" });
  return { from, to, type, amount: amount ?? null };
}

const fail = (errors) => { throw new ExchangeError(statusFor(errors), errors); };

// ------------------------------------------------------------------ pricing

function roundUpSig(base, sig = 4) {
  const s = base.toString();
  if (s.length <= sig) return base;
  const unit = 10n ** BigInt(s.length - sig);
  return ((base + unit - 1n) / unit) * unit;
}
function roundDownSig(base, sig = 4) {
  const s = base.toString();
  if (s.length <= sig) return base;
  const unit = 10n ** BigInt(s.length - sig);
  return (base / unit) * unit;
}

const usdMicros = (x) => BigInt(Math.max(1, Math.round(Number(x) * 1e6)));

/** Minimum and maximum of a route in both assets, priced from a probe quote. */
export async function limitsFor(from, to, deps = {}, relayMaxUsd = null) {
  const ref = displayToBase(REF[from.ticker] ?? "1", from.decimals);
  let j;
  try { j = await relayQuote(from, to, ref, deps); } catch (e) { throw upstreamError(e); }
  const inB = BigInt(j.details.currencyIn.amount), outB = BigInt(j.details.currencyOut.amount);
  const inUsd = Number(j.details.currencyIn.amountUsd);
  if (!(inUsd > 0) || inB <= 0n) throw new ExchangeError(503, [{ code: "TEMPORARILY_UNAVAILABLE", retryable: true, message: "no USD price for this route right now" }]);
  const minUsd = minUsdFor(from, to);
  const maxUsd = Math.min(MAX_USD, relayMaxUsd ? relayMaxUsd * 0.98 : Infinity);
  const minFrom = roundUpSig((inB * usdMicros(minUsd)) / usdMicros(inUsd) + 1n);
  const maxFrom = roundDownSig((inB * usdMicros(maxUsd)) / usdMicros(inUsd));
  const minTo = (outB * minFrom) / inB, maxTo = (outB * maxFrom) / inB;
  return {
    from: from.id, to: to.id, fromCurrency: tk(from), fromNetwork: net(from), toCurrency: tk(to), toNetwork: net(to), flow: "standard", rateType: "float",
    minAmount: num(minFrom, from.decimals), maxAmount: num(maxFrom, from.decimals),
    minAmountBase: minFrom.toString(), maxAmountBase: maxFrom.toString(),
    minAmountTo: num(minTo, to.decimals), maxAmountTo: num(maxTo, to.decimals),
    minAmountToBase: minTo.toString(), maxAmountToBase: maxTo.toString(),
    minUsd, maxUsd: Math.round(maxUsd),
    note: "Destination limits are at the current rate. Below the minimum, network costs take most of the swap; deposits Relay cannot fill are refunded.",
  };
}

function limitError(code, lim) {
  const low = code === "BELOW_LIMIT";
  return {
    code,
    sourceLimitAmount: low ? lim.minAmountBase : lim.maxAmountBase,
    destinationLimitAmount: low ? lim.minAmountToBase : lim.maxAmountToBase,
    sourceLimit: String(low ? lim.minAmount : lim.maxAmount),
    destinationLimit: String(low ? lim.minAmountTo : lim.maxAmountTo),
    message: low ? `amount is below the minimum of about $${lim.minUsd}` : `amount is above the maximum of about $${lim.maxUsd}`,
  };
}

function upstreamError(e) {
  if (e instanceof ExchangeError) return e;
  if (e instanceof ApiError) {
    if (e.messageKey === "SWAP_PAIR_NOT_FOUND_ERROR") return new ExchangeError(404, [{ code: "PAIR_UNSUPPORTED", message: e.message }]);
    if (e.messageKey === "REGION_RESTRICTED_ERROR") return new ExchangeError(403, [{ code: "ADDRESS_BLOCKED", message: e.message }]);
    if (e.status >= 500 || ["SERVICE_BUSY", "UPSTREAM_UNAVAILABLE", "NOT_CONFIGURED"].includes(e.messageKey)) return new ExchangeError(503, [{ code: "TEMPORARILY_UNAVAILABLE", retryable: true, message: e.message }]);
    return new ExchangeError(400, [{ code: "ORDER_REJECTED", message: e.message }]);
  }
  return new ExchangeError(503, [{ code: "TEMPORARILY_UNAVAILABLE", retryable: true, message: String(e?.message ?? e).slice(0, 200) }]);
}

/** Relay quote for an order, with limit errors priced in both assets. */
async function price(o, deps) {
  let j;
  try {
    j = await relayQuote(o.from, o.to, o.amount, { ...deps, tradeType: o.type === "reverse" ? "EXACT_OUTPUT" : "EXACT_INPUT" });
  } catch (e) {
    if (e instanceof ApiError && e.messageKey === "FROM_CURRENCY_MINIMUM_AMOUNT_ERROR") fail([limitError("BELOW_LIMIT", await limitsFor(o.from, o.to, deps))]);
    if (e instanceof ApiError && e.messageKey === "FROM_CURRENCY_MAXIMUM_AMOUNT_ERROR") {
      const maxUsd = Number(e.upstream?.errorData?.maxAmountUsd) || null;
      fail([limitError("ABOVE_LIMIT", await limitsFor(o.from, o.to, deps, maxUsd))]);
    }
    throw upstreamError(e);
  }
  const inUsd = Number(j.details?.currencyIn?.amountUsd);
  if (inUsd > 0 && inUsd < minUsdFor(o.from, o.to)) fail([limitError("BELOW_LIMIT", await limitsFor(o.from, o.to, deps))]);
  if (inUsd > MAX_USD) fail([limitError("ABOVE_LIMIT", await limitsFor(o.from, o.to, deps))]);
  return j;
}

const feeOf = (outBase) => (BigInt(outBase) * BigInt(FEE_BPS)) / BigInt(10000 - FEE_BPS);

function executionInOutput(j) {
  try {
    const out = BigInt(j.details.currencyOut.amount);
    const outUsd = Number(j.details.currencyOut.amountUsd);
    const exec = j.fees?.execution ?? j.fees?.relayer ?? j.fees?.gas;
    const execUsd = Math.abs(Number(exec?.usd ?? exec?.amountUsd ?? 0));
    if (!(outUsd > 0) || !(execUsd > 0)) return 0n;
    return (out * BigInt(Math.round(execUsd * 1e6))) / BigInt(Math.round(outUsd * 1e6));
  } catch { return 0n; }
}

function feeBlock(to, outBase, partner) {
  const fee = feeOf(outBase);
  return {
    bps: FEE_BPS, percent: `${(FEE_BPS / 100).toFixed(2)}%`, includedInToAmount: true,
    toAmount: num(fee, to.decimals), toAmountBase: fee.toString(),
    ...(partner ? { partner, partnerShare: "per partner agreement (up to half of the fee), paid by Tensorust; the user is not charged extra" } : {}),
  };
}

// ------------------------------------------------------------------ endpoints

export function currencies(q = {}) {
  let list = EXCHANGE_CURRENCIES;
  if (String(q.send ?? q.sell ?? "") === "true") list = list.filter((c) => c.origin !== false);
  return { status: 200, body: list.map(currencyItem) };
}

export function pairs() {
  const out = [];
  for (const a of EXCHANGE_CURRENCIES) for (const b of EXCHANGE_CURRENCIES) {
    if (a.id === b.id || a.origin === false || !routable(a, b)) continue;
    out.push({ from: a.id, to: b.id, fromCurrency: tk(a), fromNetwork: net(a), toCurrency: tk(b), toNetwork: net(b), rateTypes: ["float"] });
  }
  return { status: 200, body: out };
}

export async function limits(q = {}, deps = {}) {
  const errors = [];
  const from = resolveAsset(q, "from", errors);
  const to = resolveAsset(q, "to", errors);
  if (from && to && (from.id === to.id || from.origin === false || !routable(from, to))) errors.push({ code: "PAIR_UNSUPPORTED", message: "this pair has no route" });
  if (errors.length) fail(errors);
  return { status: 200, body: await limitsFor(from, to, deps) };
}

export async function estimate(q = {}, deps = {}) {
  const errors = [];
  const o = parseOrder(q, errors);
  if (errors.length) fail(errors);
  const j = await price(o, deps);
  const inB = BigInt(j.details.currencyIn.amount), outB = BigInt(j.details.currencyOut.amount);
  const exec = executionInOutput(j);
  return {
    status: 200,
    body: {
      from: o.from.id, to: o.to.id, fromCurrency: tk(o.from), fromNetwork: net(o.from), toCurrency: tk(o.to), toNetwork: net(o.to),
      flow: "standard", type: o.type, rateType: "float", rateTypes: ["float"], rateId: null,
      fromAmount: num(inB, o.from.decimals), toAmount: num(outB, o.to.decimals),
      fromAmountBase: inB.toString(), toAmountBase: outB.toString(),
      fee: feeBlock(o.to, outB, deps.partner ?? null),
      networkFee: { toAmount: num(exec, o.to.decimals), toAmountBase: exec.toString(), includedInToAmount: true },
      validUntil: new Date(Date.now() + 60_000).toISOString(),
      timeEstimateSeconds: j.details?.timeEstimate ?? null,
      transactionSpeedForecast: null,
      warningMessage: o.type === "reverse" ? "type=reverse creates an exact-output address: the user must send exactly fromAmount once; less is refunded, more is filled and the surplus refunded." : null,
    },
  };
}

function exchangeId(requestId, t = Date.now()) { return `${requestId}_${t.toString(36)}`; }
export function parseExchangeId(id) {
  const s = String(id ?? "").trim();
  const m = /^(0x[0-9a-fA-F]{64})_([0-9a-z]{6,10})$/.exec(s);
  if (m) return { requestId: m[1], createdAt: parseInt(m[2], 36) };
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return { requestId: s, createdAt: null };
  return null;
}

export async function create(body = {}, deps = {}) {
  const store = deps.store ?? neonStore;
  const errors = [];
  const o = parseOrder(body, errors);
  const payout = body.address ?? body.payoutAddress;
  const refund = body.refundAddress;
  let payoutAddr = null, refundAddr = null;
  if (!present(payout)) errors.push({ code: "MISSING_FIELD", field: "address", message: "address (the payout address) is required" });
  else if (o.to && !(payoutAddr = normalizeAddress(kindOf(o.to), payout))) errors.push({ code: "ADDRESS_INVALID", field: "address", message: `address is not a valid ${NET_NAME[o.to.chain]} address of an accepted format` });
  if (!present(refund)) errors.push({ code: "MISSING_FIELD", field: "refundAddress", message: "refundAddress (an address on the deposit chain) is required: failed or surplus deposits go back there" });
  else if (o.from && !(refundAddr = normalizeAddress(kindOf(o.from), refund))) errors.push({ code: "ADDRESS_INVALID", field: "refundAddress", message: `refundAddress is not a valid ${NET_NAME[o.from.chain]} address of an accepted format` });
  for (const f of ["extraId", "payoutExtraId", "refundExtraId"]) if (present(body[f])) errors.push({ code: "EXTRA_ID_UNSUPPORTED", field: f, message: "none of the offered networks uses a memo or destination tag" });
  if (errors.length) fail(errors);

  const j = await price(o, deps);
  let dep;
  try {
    dep = await railDeposit({
      from: o.from, to: o.to,
      amountBase: o.type === "direct" ? o.amount : undefined,
      buyAmountBase: o.type === "reverse" ? o.amount : undefined,
      payoutAddress: payoutAddr, refundAddress: refundAddr, partner: deps.partner ?? undefined, fetchImpl: deps.fetchImpl,
    });
  } catch (e) {
    if (e instanceof ApiError && e.status === 451) fail([{ code: "ADDRESS_BLOCKED", message: "an address in this order is on the OFAC SDN list" }]);
    if (e instanceof ApiError && e.messageKey === "FROM_CURRENCY_MINIMUM_AMOUNT_ERROR") fail([limitError("BELOW_LIMIT", await limitsFor(o.from, o.to, deps))]);
    throw upstreamError(e);
  }
  const now = Date.now();
  const id = exchangeId(dep.request_id, now);
  const fromB = o.type === "reverse" ? BigInt(dep.deposit?.amount ?? dep.sell?.amount ?? j.details.currencyIn.amount) : o.amount;
  const toB = o.type === "reverse" ? o.amount : BigInt(dep.buy?.amount ?? j.details.currencyOut.amount);
  const toMin = dep.buy?.min_amount ? BigInt(dep.buy.min_amount) : null;
  const createdAt = new Date(now).toISOString();
  try {
    await store.insert({
      id, request_id: dep.request_id, partner: deps.partner ?? null, external_id: present(body.userId) ? String(body.userId).slice(0, 200) : present(body.payload) ? JSON.stringify(body.payload).slice(0, 500) : null,
      type: o.type, from_id: o.from.id, to_id: o.to.id, amount_from: fromB.toString(), amount_to: toB.toString(), amount_to_min: toMin?.toString() ?? null,
      payin_address: dep.deposit.address, payout_address: payoutAddr, refund_address: refundAddr, created_at: createdAt,
    });
  } catch (e) { console.error("exchange store insert:", e?.message ?? e); }
  return {
    status: 200,
    body: {
      id, status: "waiting", type: o.type, flow: "standard", rateType: "float",
      from: o.from.id, to: o.to.id, fromCurrency: tk(o.from), fromNetwork: net(o.from), toCurrency: tk(o.to), toNetwork: net(o.to),
      fromAmount: num(fromB, o.from.decimals), toAmount: num(toB, o.to.decimals), fromAmountBase: fromB.toString(), toAmountBase: toB.toString(),
      toAmountMinBase: toMin?.toString() ?? null,
      payinAddress: dep.deposit.address, payinExtraId: null, payinAmountExact: o.type === "reverse",
      payoutAddress: payoutAddr, payoutExtraId: null, refundAddress: refundAddr, refundExtraId: null,
      createdAt, validUntil: new Date(now + EXPIRE_MS).toISOString(),
      fee: feeBlock(o.to, toB, deps.partner ?? null),
      timeEstimateSeconds: dep.time_estimate_s ?? null,
      statusUrl: `${PUBLIC_BASE}/order/${id}`, trackUrl: `${API_BASE}/exchange/${id}`,
      instructions: o.type === "reverse"
        ? `Send exactly ${fromBase(fromB, o.from.decimals)} ${o.from.ticker} on ${NET_NAME[o.from.chain]} to ${dep.deposit.address}, once. The payout address then receives exactly ${fromBase(toB, o.to.decimals)} ${o.to.ticker}. Less is refunded to the refund address; more is filled and the surplus refunded.`
        : `Send ${fromBase(fromB, o.from.decimals)} ${o.from.ticker} on ${NET_NAME[o.from.chain]} to ${dep.deposit.address}, once. It converts at the rate when it arrives (floating) and goes to the payout address on ${NET_NAME[o.to.chain]}.`,
      disclosure: `Tensorust LLC charges ${(FEE_BPS / 100).toFixed(2)}% of each exchange, already inside toAmount. Floating rate. Non-custodial: the deposit address belongs to Relay's protocol, Relay's solver delivers to the payout address, and deposits that cannot be filled go back to the refund address. Payout and refund addresses are screened against the OFAC SDN list. A post-quantum notary receipt is issued for every filled exchange.`,
    },
  };
}

// Relay request status -> exchange status (ChangeNOW vocabulary) and the normalized group (Edge StandardTx names).
const STATUS = { waiting: "confirming", pending: "exchanging", delayed: "exchanging", submitted: "sending", success: "finished", refund: "refunded", refunded: "refunded", failure: "failed" };
const GROUP = { waiting: "pending", confirming: "confirming", exchanging: "processing", sending: "withdrawing", finished: "complete", refunded: "refunded", failed: "failed", expired: "expired" };
export const TERMINAL = new Set(["finished", "refunded", "failed"]);

function railAsset(chain, token) {
  const native = ["0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "btc", "trx", "So11111111111111111111111111111111111111112", "native"];
  return EXCHANGE_CURRENCIES.find((c) => c.chain === chain && (native.includes(String(token)) || native.includes(String(token).toLowerCase()) ? c.type === "coin" : String(c.token).toLowerCase() === String(token).toLowerCase())) ?? null;
}

export async function status(id, deps = {}) {
  const store = deps.store ?? neonStore;
  const parsed = parseExchangeId(id);
  if (!parsed) fail([{ code: "NOT_FOUND", message: "unknown exchange id" }]);
  let rec = null;
  try { rec = await store.get(String(id).trim()); } catch (e) { console.error("exchange store get:", e?.message ?? e); }
  let r;
  try { r = await railStatus(parsed.requestId, { fetchImpl: deps.fetchImpl }); } catch (e) {
    if (e instanceof ApiError && e.status === 404) throw new ExchangeError(404, [{ code: "NOT_FOUND", message: `exchange ${id} does not exist` }]);
    throw upstreamError(e);
  }
  const from = (rec && EXCHANGE_CURRENCIES.find((c) => c.id === rec.from_id)) || railAsset(r.chain, r.token);
  const to = (rec && EXCHANGE_CURRENCIES.find((c) => c.id === rec.to_id)) || railAsset(r.dest_chain, r.buy_token);
  const deps_ = r.deposits ?? [];
  const d = deps_.find((x) => x.status === "success") ?? deps_[0] ?? null;
  const createdMs = rec ? new Date(rec.created_at).getTime() : parsed.createdAt;
  let st = "waiting";
  if (d) st = STATUS[d.status] ?? "exchanging";
  else if (createdMs && Date.now() - createdMs > EXPIRE_MS) st = "expired";
  const finishedAt = TERMINAL.has(st) ? (d?.updated_at ? new Date(d.updated_at).toISOString() : new Date().toISOString()) : null;
  const refunded = st === "refunded";
  const out = {
    id: String(id).trim(), status: st, statusGroup: GROUP[st], type: rec?.type ?? (r.mode === "exact_output" ? "reverse" : "direct"), rateType: "float",
    from: from?.id ?? null, to: to?.id ?? null,
    fromCurrency: from ? tk(from) : null, fromNetwork: from ? net(from) : r.chain, toCurrency: to ? tk(to) : null, toNetwork: to ? net(to) : r.dest_chain,
    fromEvmChainId: from ? EVM_ID[from.chain] ?? null : null, toEvmChainId: to ? EVM_ID[to.chain] ?? null : null,
    fromTokenContract: from?.contract ?? null, toTokenContract: to?.contract ?? null,
    expectedAmountFromBase: rec?.amount_from ?? null, expectedAmountToBase: rec?.amount_to ?? null,
    expectedAmountFrom: rec?.amount_from && from ? num(rec.amount_from, from.decimals) : null,
    expectedAmountTo: rec?.amount_to && to ? num(rec.amount_to, to.decimals) : null,
    amountFromBase: d?.sell_amount ?? null, amountToBase: !refunded ? d?.buy_amount ?? null : null,
    amountFrom: d?.sell_amount && from ? num(d.sell_amount, from.decimals) : null,
    amountTo: !refunded && d?.buy_amount && to ? num(d.buy_amount, to.decimals) : null,
    payinAddress: r.address, payinExtraId: null, payoutAddress: rec?.payout_address ?? r.recipient, payoutExtraId: null,
    refundAddress: rec?.refund_address ?? null, refundExtraId: null,
    payinHash: d?.in_tx ?? null, payoutHash: !refunded ? d?.out_tx ?? null : null, refundHash: refunded ? d?.out_tx ?? null : null,
    createdAt: createdMs ? new Date(createdMs).toISOString() : null, updatedAt: d?.updated_at ?? null, finishedAt,
    failReason: d?.fail_reason ?? null,
    fee: to && d?.buy_amount && !refunded ? feeBlock(to, d.buy_amount, null) : { bps: FEE_BPS, percent: `${(FEE_BPS / 100).toFixed(2)}%` },
    pqReceipt: d?.receipt ?? null,
    statusUrl: `${PUBLIC_BASE}/order/${String(id).trim()}`,
    rail: `${RAIL}/api/swap/deposit?address=${r.address}`,
  };
  if (rec && (rec.status !== st || (TERMINAL.has(st) && !rec.finished_at))) {
    try {
      await store.update(rec.id, { status: st, amount_from_actual: out.amountFromBase, amount_to_actual: out.amountToBase, payin_hash: out.payinHash, payout_hash: out.payoutHash, refund_hash: out.refundHash, finished_at: finishedAt });
    } catch (e) { console.error("exchange store update:", e?.message ?? e); }
  }
  return { status: 200, body: out, partner: rec?.partner ?? null };
}

function dateParam(v, dflt) {
  if (!present(v)) return dflt;
  const s = String(v).trim();
  const d = /^\d{9,13}$/.test(s) ? new Date(Number(s) * (s.length <= 10 ? 1000 : 1)) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Partner reporting: the partner's exchanges created in [startDate, endDate), oldest first, statuses refreshed. */
export async function transactions(q = {}, deps = {}) {
  const store = deps.store ?? neonStore;
  if (!deps.partner) fail([{ code: "UNAUTHORIZED", message: "a partner API key is required (x-api-key)" }]);
  const end = dateParam(q.endDate ?? q.end ?? q.dateTo, new Date());
  const start = dateParam(q.startDate ?? q.start ?? q.dateFrom, new Date(0));
  const errors = [];
  if (!start) errors.push({ code: "MISSING_FIELD", field: "startDate", message: "startDate must be an ISO 8601 date or a unix timestamp" });
  if (!end) errors.push({ code: "MISSING_FIELD", field: "endDate", message: "endDate must be an ISO 8601 date or a unix timestamp" });
  if (errors.length) fail(errors);
  const limit = Math.max(1, Math.min(100, Number(q.limit) || 100));
  const offset = Math.max(0, Number(q.offset) || 0);
  if (!(await store.configured())) throw new ExchangeError(503, [{ code: "TEMPORARILY_UNAVAILABLE", retryable: true, message: "reporting storage is not configured on this deployment" }]);
  const page = await store.list(deps.partner, start, end, limit, offset);
  const txs = [];
  const queue = [...page.rows];
  async function worker() {
    for (let row = queue.shift(); row; row = queue.shift()) {
      let rec = null;
      try { rec = (await status(row.id, { ...deps, store })).body; } catch { rec = null; }
      txs.push({ row, rec });
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  txs.sort((a, b) => new Date(a.row.created_at) - new Date(b.row.created_at) || a.row.id.localeCompare(b.row.id));
  return {
    status: 200,
    body: {
      partner: deps.partner, startDate: start.toISOString(), endDate: end.toISOString(), limit, offset, total: page.total,
      nextOffset: offset + page.rows.length < page.total ? offset + page.rows.length : null,
      amountUnits: "…Base fields are native integer units (strings); the others are display units",
      transactions: txs.map(({ row, rec }) => rec ?? {
        id: row.id, status: row.status, statusGroup: GROUP[row.status] ?? "other", from: row.from_id, to: row.to_id,
        expectedAmountFromBase: row.amount_from, expectedAmountToBase: row.amount_to, payinAddress: row.payin_address,
        payoutAddress: row.payout_address, refundAddress: row.refund_address, payinHash: row.payin_hash, payoutHash: row.payout_hash,
        createdAt: new Date(row.created_at).toISOString(), finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
        note: "live status unavailable for this record right now; stored status shown",
      }).map((t, i) => ({ ...t, externalId: txs[i].row.external_id ?? null })),
    },
  };
}

export function index() {
  return {
    status: 200,
    body: {
      service: "qstate swap exchange-provider API (Tensorust LLC)",
      version: "v1",
      base: API_BASE,
      docs: "https://github.com/Mattbusel/qstate-ledger/blob/main/docs/EXCHANGE_API.md",
      model: "Floating-rate instant exchange through single-use Relay deposit addresses created by the qstate swap rail. Non-custodial, no account or KYC for users, payout and refund addresses screened against the OFAC SDN list, post-quantum receipt per filled exchange.",
      fee: { bps: FEE_BPS, percent: `${(FEE_BPS / 100).toFixed(2)}%`, included: "inside every quoted toAmount; no other Tensorust charge" },
      endpoints: {
        "GET /currencies": "assets (ticker + network, id, EVM chainId, token contract, decimals, send/receive)",
        "GET /pairs": "every offered direction",
        "GET /limits?fromCurrency&fromNetwork&toCurrency&toNetwork": "min and max in both assets (aliases /min-amount, /range)",
        "GET /estimate?…&fromAmount= | &toAmount=&type=reverse": "quote (alias /estimated-amount)",
        "POST /exchange": "create: {fromCurrency, fromNetwork, toCurrency, toNetwork, fromAmount | toAmount + type: reverse, address, refundAddress, userId?} -> id + payinAddress",
        "GET /exchange/{id}": "status, unauthenticated (alias /exchange/by-id?id=)",
        "GET /transactions?startDate&endDate&limit&offset": "partner report (x-api-key required)",
      },
      statusValues: { waiting: "no deposit yet", confirming: "deposit seen, confirming", exchanging: "converting", sending: "payout in flight", finished: "delivered", refunded: "returned to refundAddress", failed: "failed", expired: "no deposit within 24 h" },
      addressFormats: ADDRESS_FORMATS,
      auth: "Optional partner key (x-api-key or x-changenow-api-key) attributes exchanges for revenue share and reporting; status needs no key.",
      support: "mattbusel@tensorust.com",
      statusPage: `${PUBLIC_BASE}/order/{id}`,
    },
  };
}
