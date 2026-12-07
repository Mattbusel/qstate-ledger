import { test } from "node:test";
import assert from "node:assert/strict";

const PRIV = "1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020101";
process.env.LEDGER_SWAP_PROD_PRIVATE_KEY = PRIV;
process.env.LEDGER_SWAP_TEST_PRIVATE_KEY = "2f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020102";
process.env.RELAY_API_KEY = "test-key";

const { currencies, pairs, quote, swapFloat, status, appOrder, publicKeys } = await import("../lib/provider.js");
const { decodeNewTransactionResponse, verifyPayload } = await import("../lib/payload.js");
const { route } = await import("../api/router.js");

const DEP = "0x1e3C42114FC79D2E1Cb7E78334e9Eb47Cd5922C1";
const REQ = "0x" + "ab".repeat(32);

function mockFetch(handlers) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    for (const [pat, fn] of handlers) if (url.includes(pat)) { const [status, json] = fn(url, init); return { ok: status < 400, status, json: async () => json }; }
    return { ok: false, status: 599, json: async () => ({}) };
  };
  f.calls = calls;
  return f;
}

const relayOk = () => [200, {
  details: { currencyIn: { amount: "100000000000000000", amountUsd: "300.1" }, currencyOut: { amount: "290123456", amountUsd: "290.12" } },
  fees: { app: { amount: "850000000000000", usd: "-2.55" }, execution: { amount: "190000000000000", usd: "-0.58" } },
  steps: [{ depositAddress: { address: DEP } }],
}];

test("currencies: Ledger schema (blockchain or chainId, contract for tokens), paginated", () => {
  const all = currencies({}).body;
  assert.equal(all.next_cursor, null);
  const btc = all.currencies.find((c) => c.id === "bitcoin");
  assert.deepEqual(btc, { id: "bitcoin", type: "coin", blockchain: "bitcoin" });
  const usdc = all.currencies.find((c) => c.id === "ethereum/erc20/usd__coin");
  assert.deepEqual(usdc, { id: "ethereum/erc20/usd__coin", type: "token", blockchain: "ethereum", chainId: 1, contract: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" });
  const p1 = currencies({ limit: 5 }).body;
  assert.equal(p1.currencies.length, 5);
  assert.equal(p1.next_cursor, "5");
});

test("pairs: float only, never a currency with itself", () => {
  const p = pairs({}).body.pairs;
  assert.ok(p.length > 100);
  assert.ok(p.every((x) => x.from !== x.to && x.tradeMethod.join() === "float"));
  assert.ok(!p.some((x) => x.from === "polygon" || x.from === "ethereum/erc20/wrapped_bitcoin" || (x.from === "solana" && x.to === "bitcoin")));
  assert.ok(p.some((x) => x.to === "polygon"));
});

test("quote: Relay deposit-address price with Tensorust's fee, Ledger fields", async () => {
  const f = mockFetch([["api.relay.link/quote/v3", relayOk]]);
  const r = await quote({ from: "ethereum", to: "ethereum/erc20/usd__coin", amount: "0.1" }, { fetchImpl: f });
  assert.equal(r.status, 200);
  assert.equal(r.body.amountTo, "290.123456");
  assert.equal(r.body.tradeMethod, "float");
  assert.equal(r.body.referralFees, "0");
  assert.ok(Number(r.body.providerFees) > 2.4 && Number(r.body.providerFees) < 2.6, r.body.providerFees);
  assert.ok(Number(r.body.payoutNetworkFees) > 0.5 && Number(r.body.payoutNetworkFees) < 0.7, r.body.payoutNetworkFees);
  const sent = f.calls[0].body;
  assert.equal(sent.useDepositAddress, true);
  assert.equal(sent.amount, "100000000000000000");
  assert.deepEqual(sent.appFees, [{ recipient: "0xb19c8FB898Cb41d20A7fC6c5319472CE27EF12B2", fee: "85" }]);
  assert.equal(f.calls[0].init.headers["x-api-key"], "test-key");
});

test("quote: minimum amount error carries minRequiredAmount", async () => {
  const f = mockFetch([["api.relay.link/quote/v3", () => [200, { details: { currencyIn: { amount: "1000000000000000", amountUsd: "3" }, currencyOut: { amount: "2900000", amountUsd: "2.9" } }, fees: {} }]]]);
  await assert.rejects(quote({ from: "ethereum", to: "ethereum/erc20/usd__coin", amount: "0.001" }, { fetchImpl: f }), (e) => e.messageKey === "FROM_CURRENCY_MINIMUM_AMOUNT_ERROR" && Number(e.additionalFields.minRequiredAmount) > 0.003);
});

test("quote: unknown currency, same-currency and unroutable pairs are refused with Ledger error keys", async () => {
  await assert.rejects(quote({ from: "dogecoin", to: "bitcoin", amount: "1" }), (e) => e.messageKey === "CURRENCY_FROM_NOT_FOUND_ERROR");
  await assert.rejects(quote({ from: "bitcoin", to: "bitcoin", amount: "1" }), (e) => e.messageKey === "SWAP_PAIR_NOT_FOUND_ERROR");
  await assert.rejects(quote({ from: "polygon", to: "bitcoin", amount: "100" }), (e) => e.messageKey === "SWAP_PAIR_NOT_FOUND_ERROR");
  await assert.rejects(quote({ from: "solana", to: "bitcoin", amount: "1" }), (e) => e.messageKey === "SWAP_PAIR_NOT_FOUND_ERROR");
});

test("quote: Relay rate limiting answers 503, not a missing pair", async () => {
  const f = mockFetch([["api.relay.link/quote/v3", () => [429, { message: "Could not process request. Please try again later." }]]]);
  await assert.rejects(quote({ from: "ethereum", to: "bitcoin", amount: "1" }, { fetchImpl: f }), (e) => e.status === 503);
});

test("swap/float: rail deposit address -> signed payload the Exchange app can verify", async () => {
  const f = mockFetch([["/api/swap/deposit", () => [201, { deposit: { address: DEP }, request_id: REQ, buy: { amount: "290123456", min_amount: "287000000" } }]]]);
  const nonce = "c0".repeat(32);
  const r = await swapFloat({
    amount: "0.1", currencyFrom: "ethereum", currencyTo: "ethereum/erc20/usd__coin",
    refundAddress: "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D", payoutAddress: "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D",
    payloadCurrencyFrom: "ETH", payloadCurrencyTo: "USDC", nonce,
  }, "prod", { fetchImpl: f });
  assert.equal(r.status, 200);
  assert.equal(r.body.payinAddress, DEP);
  assert.ok(r.body.swapId.startsWith(REQ + "_"));
  const sent = f.calls[0].body;
  assert.deepEqual({ chain: sent.chain, sell_token: sent.sell_token, dest_chain: sent.dest_chain, single_use: sent.single_use, sell_amount: sent.sell_amount },
    { chain: "ethereum", sell_token: "native", dest_chain: "ethereum", single_use: true, sell_amount: "100000000000000000" });
  assert.equal(sent.buy_token, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
  const pub = publicKeys().prod.publicKey;
  assert.ok(verifyPayload(r.body.providerSig, pub));
  assert.ok(!verifyPayload(r.body.providerSig, publicKeys().test.publicKey));
  const d = decodeNewTransactionResponse(Buffer.from(r.body.providerSig.payload, "base64url"));
  assert.equal(d.payin_address, DEP);
  assert.equal(d.currency_from, "ETH");
  assert.equal(d.currency_to, "USDC");
  assert.equal(Buffer.from(d.device_transaction_id_ng).toString("hex"), nonce);
  assert.equal(BigInt("0x" + Buffer.from(d.amount_to_provider).toString("hex")), 100000000000000000n);
  assert.equal(BigInt("0x" + Buffer.from(d.amount_to_wallet).toString("hex")), 290123456n);
});

test("swap/float: sanctions block from the rail answers 451 REGION_RESTRICTED_ERROR", async () => {
  const f = mockFetch([["/api/swap/deposit", () => [451, { error: "address is on the OFAC SDN list" }]]]);
  await assert.rejects(swapFloat({ amount: "0.1", currencyFrom: "ethereum", currencyTo: "bitcoin", refundAddress: "0x098B716B8Aaf21512996dC57EB0615e2383E2f96", payoutAddress: "bc1qnaxajr8t42370mamx257kuxfq4z8w4j9hwqqnl", payloadCurrencyFrom: "ETH", payloadCurrencyTo: "BTC", nonce: "01".repeat(32) }, "prod", { fetchImpl: f }),
    (e) => e.status === 451 && e.messageKey === "REGION_RESTRICTED_ERROR");
});

test("status: maps the rail's deposit record to Ledger statuses", async () => {
  const mk = (deposits) => mockFetch([["/api/swap/deposit?request_id=", () => [200, { address: DEP, dest_chain: "ethereum", buy_token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", deposits }]]]);
  const id = `${REQ}_${Date.now().toString(36)}`;
  let r = await status({ swapId: id }, { fetchImpl: mk([]) });
  assert.equal(r.body.status, "PENDING");
  r = await status({ swapId: id }, { fetchImpl: mk([{ status: "success", in_tx: "0xin", out_tx: "0xout", buy_amount: "290123456" }]) });
  assert.deepEqual([r.body.status, r.body.amount, r.body.payinTransactionId, r.body.payoutTransactionId], ["FINISHED", "290.123456", "0xin", "0xout"]);
  r = await status({ swapId: id }, { fetchImpl: mk([{ status: "refund" }]) });
  assert.equal(r.body.status, "REFUNDED");
  const old = `${REQ}_${(Date.now() - 2 * 86400000).toString(36)}`;
  r = await status({ swapId: old }, { fetchImpl: mk([]) });
  assert.equal(r.body.status, "EXPIRED");
  for (const k of ["status", "amount", "payinTransactionId", "payoutTransactionId", "providerFees", "referralFees", "payoutNetworkFees"]) assert.ok(k in r.body, k);
});

test("app/order: deposit order for the Live App with the fee disclosed", async () => {
  const f = mockFetch([["/api/swap/deposit", () => [201, { deposit: { address: DEP }, request_id: REQ, buy: { amount: "1000000000000000" } }]]]);
  const r = await appOrder({ from: "solana", to: "base", amount: "1.5", refundAddress: "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw8CLSKcqQjEF", payoutAddress: "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D" }, { fetchImpl: f });
  assert.equal(r.status, 201);
  assert.equal(r.body.sendBase, "1500000000");
  assert.equal(r.body.receive, "0.001");
  assert.match(r.body.disclosure, /0\.85%/);
});

test("router: paths, environments and error shape", async () => {
  assert.equal((await route("GET", "/v1/currencies", {}, {})).status, 200);
  assert.equal((await route("GET", "/test/v1/pairs", {}, {})).status, 200);
  assert.equal((await route("GET", "/health", {}, {})).body.ok, true);
  const keys = (await route("GET", "/.well-known/ledger-swap-keys", {}, {})).body.keys;
  assert.match(keys.prod.publicKey, /^04/);
  await assert.rejects(route("POST", "/v1/swap/fixed", {}, {}), (e) => e.messageKey === "SWAP_QUOTE_NOT_FOUND_ERROR");
  await assert.rejects(route("GET", "/v1/nope", {}, {}), (e) => e.status === 404);
});
