import { test } from "node:test";
import assert from "node:assert/strict";

process.env.RELAY_API_KEY = "test-key";
process.env.EXCHANGE_KEY_SECRET = "s".repeat(48);
delete process.env.QSWAP_DATABASE_URL;
delete process.env.QSWAP_POSTGRES_URL;

const ex = await import("../lib/exchange.js");
const { normalizeAddress } = await import("../lib/addresses.js");
const { partnerKey, partnerFor } = await import("../lib/partner-keys.js");
const { memoryStore } = await import("../lib/store.js");
const { route } = await import("../api/router.js");
const { CURRENCIES } = await import("../lib/currencies.js");

const DEP = "0x1e3c42114fc79d2e1cb7e78334e9eb47cd5922c1";
const REQ = "0x" + "ab".repeat(32);
const ETH_ADDR = "0x5f2dAbA9EA8B95d86195412A24F3Ab0168791696";
const BTC_ADDR = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

function mockFetch(handlers) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    for (const [pat, fn] of handlers) if (url.includes(pat)) { const [status, json] = fn(url, init, calls[calls.length - 1].body); return { ok: status < 400, status, json: async () => json }; }
    return { ok: false, status: 599, json: async () => ({}) };
  };
  f.calls = calls;
  return f;
}

// 0.1 ETH ($300) -> 290.123456 USDC; scales linearly with the requested amount so limit probes price consistently.
const relay = (usdPerEth = 3000) => (url, init, body) => {
  const amt = BigInt(body.amount);
  if (body.tradeType === "EXACT_OUTPUT") {
    const inWei = (amt * 10n ** 12n * 1000n) / (BigInt(usdPerEth) * 967n);
    return [200, { details: { currencyIn: { amount: inWei.toString(), amountUsd: String(Number(inWei) / 1e18 * usdPerEth) }, currencyOut: { amount: body.amount, amountUsd: String(Number(amt) / 1e6) }, timeEstimate: 12 }, fees: {} }];
  }
  const usd = Number(amt) / 1e18 * usdPerEth;
  const out = (amt * BigInt(usdPerEth) * 967n) / (1000n * 10n ** 12n);
  return [200, { details: { currencyIn: { amount: body.amount, amountUsd: String(usd) }, currencyOut: { amount: out.toString(), amountUsd: String(Number(out) / 1e6) }, timeEstimate: 12 }, fees: { execution: { usd: "-0.58" } } }];
};

test("addresses: every encoding of an accepted format, decoded by chain rules", () => {
  assert.equal(normalizeAddress("bitcoin", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"), "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa");
  assert.equal(normalizeAddress("bitcoin", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy"), "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy");
  assert.equal(normalizeAddress("bitcoin", BTC_ADDR), BTC_ADDR);
  assert.equal(normalizeAddress("bitcoin", BTC_ADDR.toUpperCase()), BTC_ADDR, "uppercase bech32 (QR form) is the same address");
  const taproot = "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0";
  assert.equal(normalizeAddress("bitcoin", taproot), taproot, "bech32m taproot");
  assert.equal(normalizeAddress("bitcoin", "bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7k7grplx"), null, "v1 program with a bech32 (not bech32m) checksum");
  assert.equal(normalizeAddress("bitcoin", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5"), null, "bad checksum");
  assert.equal(normalizeAddress("bitcoin", "Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"), null, "mixed case bech32");
  assert.equal(normalizeAddress("bitcoin", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx"), null, "testnet");
  assert.equal(normalizeAddress("bitcoin", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb"), null, "base58 checksum");
  assert.equal(normalizeAddress("evm", ETH_ADDR), ETH_ADDR.toLowerCase());
  assert.equal(normalizeAddress("evm", ETH_ADDR.slice(2)), ETH_ADDR.toLowerCase(), "0x prefix optional");
  assert.equal(normalizeAddress("evm", "0x1234"), null);
  assert.equal(normalizeAddress("solana", "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw8CLSKcqQjEF"), "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw8CLSKcqQjEF");
  assert.equal(normalizeAddress("solana", "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw"), null, "not 32 bytes (Solana addresses carry no checksum)");
  assert.equal(normalizeAddress("tron", "TSALA6Cf94XgJhkgXnZ2fFbjFgE2JGZP5a"), "TSALA6Cf94XgJhkgXnZ2fFbjFgE2JGZP5a");
  assert.equal(normalizeAddress("tron", "41b19c8fb898cb41d20a7fc6c5319472ce27ef12b2"), "TSALA6Cf94XgJhkgXnZ2fFbjFgE2JGZP5a", "Tron hex form of the same account");
  assert.equal(normalizeAddress("tron", "TSALA6Cf94XgJhkgXnZ2fFbjFgE2JGZP5b"), null);
});

test("amounts: display strings, numbers and exponent notation, truncated to the asset's decimals", () => {
  assert.equal(ex.displayToBase("1e-7", 8), 10n);
  assert.equal(ex.displayToBase(1.5, 6), 1500000n);
  assert.equal(ex.displayToBase("0.123456789", 6), 123456n);
  assert.equal(ex.displayToBase(".5", 2), 50n);
  assert.equal(ex.displayToBase("2E3", 0), 2000n);
  assert.equal(ex.displayToBase("abc", 6), null);
  assert.equal(ex.displayToBase("-1", 6), null);
});

test("currencies: ticker + network, ids, EVM chainId and contract; Ledger's lists unchanged", () => {
  const list = ex.currencies().body;
  const usdtTron = list.find((c) => c.ticker === "usdt" && c.network === "trx");
  assert.equal(usdtTron.tokenContract, "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t");
  const usdcBase = list.find((c) => c.ticker === "usdc" && c.network === "base");
  assert.equal(usdcBase.evmChainId, 8453);
  assert.equal(usdcBase.legacyTicker, "usdcbase");
  assert.equal(list.find((c) => c.id === "arbitrum").legacyTicker, "etharb");
  assert.equal(list.find((c) => c.id === "bitcoin").legacyTicker, "btc");
  assert.equal(list.find((c) => c.ticker === "pol").send, false);
  assert.ok(!CURRENCIES.some((c) => c.chain === "tron"), "Tron stays out of the Ledger provider list");
  const errs = [];
  assert.equal(ex.resolveAsset({ fromNetwork: "8453", fromContract: "0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913" }, "from", errs).id, "base/erc20/usd_coin", "chainId + checksum-cased contract");
  assert.equal(ex.resolveAsset({ toCurrency: "usdttrc20" }, "to", errs).id, "tron/trc20/tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t");
  assert.equal(ex.resolveAsset({ from: "btc" }, "from", errs).id, "bitcoin");
  assert.equal(ex.resolveAsset({ toCurrency: "eth", toNetwork: "arbitrum" }, "to", errs).id, "arbitrum");
  assert.deepEqual(errs, []);
  ex.resolveAsset({ fromCurrency: "usdc" }, "from", errs);
  assert.equal(errs[0].code, "CURRENCY_UNSUPPORTED", "ambiguous ticker without a network");
  assert.ok(ex.pairs().body.some((p) => p.fromNetwork === "trx" && p.toNetwork === "btc"));
});

test("estimate: direct and reverse (EXACT_OUTPUT), native and display amounts, fee inside toAmount", async () => {
  const f = mockFetch([["api.relay.link/quote/v3", relay()]]);
  const r = await ex.estimate({ fromCurrency: "eth", fromNetwork: "eth", toCurrency: "usdc", toNetwork: "base", fromAmount: "0.1" }, { fetchImpl: f });
  assert.equal(r.body.type, "direct");
  assert.equal(r.body.fromAmountBase, "100000000000000000");
  assert.equal(r.body.toAmountBase, "290100000");
  assert.equal(r.body.toAmount, 290.1);
  assert.equal(r.body.rateType, "float");
  assert.equal(r.body.fee.bps, 85);
  assert.equal(f.calls[0].body.tradeType, "EXACT_INPUT");
  assert.equal(f.calls[0].body.destinationChainId, 8453);
  const rev = await ex.estimate({ from: "ethereum", to: "base/erc20/usd_coin", toAmount: "500", type: "reverse" }, { fetchImpl: f });
  assert.equal(rev.body.type, "reverse");
  assert.equal(rev.body.toAmountBase, "500000000");
  assert.equal(f.calls[1].body.tradeType, "EXACT_OUTPUT");
  assert.equal(f.calls[1].body.amount, "500000000");
});

test("errors: every problem in one response, machine-readable codes", async () => {
  await assert.rejects(ex.estimate({ fromCurrency: "doge", toCurrency: "btc", fromAmount: "-1", countryCode: "IR", rateType: "fixed" }), (e) => {
    const codes = e.errors.map((x) => x.code).sort();
    assert.deepEqual(codes, ["CURRENCY_UNSUPPORTED", "RATE_TYPE_UNSUPPORTED", "REGION_UNSUPPORTED"]);
    assert.equal(e.status, 403);
    return true;
  });
  await assert.rejects(ex.estimate({ fromCurrency: "pol", fromNetwork: "matic", toCurrency: "btc", fromAmount: "100" }), (e) => e.errors[0].code === "PAIR_UNSUPPORTED" && e.status === 404);
  await assert.rejects(ex.estimate({ fromCurrency: "eth", toCurrency: "btc", fromAmount: "0" }), (e) => e.errors[0].code === "AMOUNT_INVALID");
});

test("limits: BELOW_LIMIT and ABOVE_LIMIT carry both assets in native and display units", async () => {
  const f = mockFetch([["api.relay.link/quote/v3", relay()]]);
  await assert.rejects(ex.estimate({ fromCurrency: "eth", toCurrency: "usdc", toNetwork: "base", fromAmount: "0.001" }, { fetchImpl: f }), (e) => {
    const x = e.errors[0];
    assert.equal(x.code, "BELOW_LIMIT");
    assert.ok(BigInt(x.sourceLimitAmount) > 3000000000000000n && BigInt(x.sourceLimitAmount) < 3500000000000000n, x.sourceLimitAmount);
    assert.ok(BigInt(x.destinationLimitAmount) > 9000000n && BigInt(x.destinationLimitAmount) < 10500000n, x.destinationLimitAmount);
    assert.ok(Number(x.sourceLimit) > 0.003);
    return true;
  });
  const high = mockFetch([["api.relay.link/quote/v3", (u, i, body) => BigInt(body.amount) > 10n ** 20n
    ? [400, { message: "Quote amount exceeds the maximum for this pair (max about $1,000)", errorCode: "AMOUNT_TOO_HIGH", errorData: { maxAmountUsd: "1000" } }]
    : relay()(u, i, body)]]);
  await assert.rejects(ex.estimate({ fromCurrency: "eth", toCurrency: "usdc", toNetwork: "base", fromAmount: "500" }, { fetchImpl: high }), (e) => {
    const x = e.errors[0];
    assert.equal(x.code, "ABOVE_LIMIT");
    assert.ok(Number(x.sourceLimit) > 0.3 && Number(x.sourceLimit) < 0.34, x.sourceLimit);
    assert.ok(Number(x.destinationLimit) > 900 && Number(x.destinationLimit) < 1000, x.destinationLimit);
    return true;
  });
  const lim = await ex.limits({ fromCurrency: "eth", toCurrency: "usdc", toNetwork: "base" }, { fetchImpl: f });
  assert.ok(lim.body.minAmount > 0 && lim.body.maxAmount > lim.body.minAmount);
  assert.ok(BigInt(lim.body.minAmountToBase) > 0n);
});

const railCreate = (url, init, body) => [201, {
  request_id: REQ, deposit: { address: DEP, amount: body.buy_amount ? "172000000000000000" : null },
  sell: { amount: body.sell_amount ?? "172000000000000000" }, buy: { amount: body.buy_amount ?? "290100000", min_amount: "287000000" }, time_estimate_s: 12,
}];

test("create: rail deposit address, canonical addresses, partner attribution, stored record", async () => {
  const store = memoryStore();
  const f = mockFetch([["api.relay.link/quote/v3", relay()], ["/api/swap/deposit", railCreate]]);
  const r = await ex.create({ fromCurrency: "eth", toCurrency: "btc", fromAmount: "0.1", address: BTC_ADDR.toUpperCase(), refundAddress: ETH_ADDR, userId: "edge-123" }, { fetchImpl: f, store, partner: "acme" });
  assert.equal(r.body.payinAddress, DEP);
  assert.equal(r.body.payoutAddress, BTC_ADDR);
  assert.equal(r.body.status, "waiting");
  assert.match(r.body.id, /^0x(ab){32}_[0-9a-z]+$/);
  assert.match(r.body.statusUrl, /\/order\/0x/);
  const sent = f.calls.find((c) => c.url.includes("/api/swap/deposit")).body;
  assert.deepEqual({ chain: sent.chain, dest_chain: sent.dest_chain, sell_token: sent.sell_token, buy_token: sent.buy_token, recipient: sent.recipient, refund_to: sent.refund_to, sell_amount: sent.sell_amount, partner: sent.partner, single_use: sent.single_use },
    { chain: "ethereum", dest_chain: "bitcoin", sell_token: "native", buy_token: "native", recipient: BTC_ADDR, refund_to: ETH_ADDR.toLowerCase(), sell_amount: "100000000000000000", partner: "acme", single_use: true });
  const rec = store.rows.get(r.body.id);
  assert.equal(rec.partner, "acme");
  assert.equal(rec.external_id, "edge-123");
  const rev = await ex.create({ fromCurrency: "eth", toCurrency: "usdc", toNetwork: "base", toAmount: "500", address: ETH_ADDR, refundAddress: ETH_ADDR }, { fetchImpl: f, store });
  assert.equal(rev.body.payinAmountExact, true);
  assert.equal(rev.body.fromAmountBase, "172000000000000000");
  assert.equal(f.calls.filter((c) => c.url.includes("/api/swap/deposit")).pop().body.buy_amount, "500000000");
});

test("create: address problems are their own codes, all returned together; sanctions are 403", async () => {
  await assert.rejects(ex.create({ fromCurrency: "eth", toCurrency: "btc", fromAmount: "0.1", address: ETH_ADDR, refundAddress: BTC_ADDR, extraId: "123" }), (e) => {
    assert.deepEqual(e.errors.map((x) => `${x.code}:${x.field}`).sort(), ["ADDRESS_INVALID:address", "ADDRESS_INVALID:refundAddress", "EXTRA_ID_UNSUPPORTED:extraId"]);
    return true;
  });
  const f = mockFetch([["api.relay.link/quote/v3", relay()], ["/api/swap/deposit", () => [451, { error: "recipient is on the OFAC SDN list" }]]]);
  await assert.rejects(ex.create({ fromCurrency: "eth", toCurrency: "btc", fromAmount: "0.1", address: BTC_ADDR, refundAddress: ETH_ADDR }, { fetchImpl: f, store: memoryStore() }), (e) => e.status === 403 && e.errors[0].code === "ADDRESS_BLOCKED");
});

test("status: rail fills map to the exchange vocabulary; store updated; expired after 24 h; unknown ids 404", async () => {
  const store = memoryStore();
  const id = `${REQ}_${(Date.now() - 60_000).toString(36)}`;
  await store.insert({ id, request_id: REQ, partner: "acme", type: "direct", from_id: "ethereum", to_id: "bitcoin", amount_from: "100000000000000000", amount_to: "480000", payin_address: DEP, payout_address: BTC_ADDR, refund_address: ETH_ADDR.toLowerCase(), created_at: new Date(Date.now() - 60_000).toISOString() });
  const fill = mockFetch([["/api/swap/deposit?request_id=", () => [200, { address: DEP, chain: "ethereum", token: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", dest_chain: "bitcoin", buy_token: "btc", recipient: BTC_ADDR, mode: "convert",
    deposits: [{ request_id: REQ, status: "success", in_tx: "0xin", out_tx: "btcout", sell_amount: "100000000000000000", buy_amount: "479000", updated_at: "2026-12-07T12:00:00.000Z", receipt: { record_sha256: "ab" } }] }]]]);
  const s = (await ex.status(id, { fetchImpl: fill, store })).body;
  assert.equal(s.status, "finished");
  assert.equal(s.statusGroup, "complete");
  assert.equal(s.amountTo, 0.00479);
  assert.equal(s.payoutHash, "btcout");
  assert.equal(s.finishedAt, "2026-12-07T12:00:00.000Z");
  assert.equal(s.fromCurrency, "eth");
  assert.equal(store.rows.get(id).status, "finished");
  assert.equal(store.rows.get(id).payout_hash, "btcout");

  const old = `${REQ}_${(Date.now() - 25 * 3600_000).toString(36)}`;
  const none = mockFetch([["/api/swap/deposit?request_id=", () => [200, { address: DEP, chain: "base", token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", dest_chain: "solana", buy_token: "So11111111111111111111111111111111111111112", recipient: "x", deposits: [] }]]]);
  const e = (await ex.status(old, { fetchImpl: none, store: memoryStore() })).body;
  assert.equal(e.status, "expired");
  assert.equal(e.fromCurrency, "usdc");
  assert.equal(e.toCurrency, "sol");
  await assert.rejects(ex.status("nope", { store: memoryStore() }), (x) => x.status === 404 && x.errors[0].code === "NOT_FOUND");
  const missing = mockFetch([["/api/swap/deposit?request_id=", () => [404, { error: "this deposit address was not created through qstate swap" }]]]);
  await assert.rejects(ex.status(id, { fetchImpl: missing, store }), (x) => x.status === 404);
});

test("partner keys and reporting: keyed, date-bounded, paginated", async () => {
  const key = partnerKey("acme");
  assert.equal(partnerFor(key), "acme");
  assert.throws(() => partnerFor(key.slice(0, -1) + (key.endsWith("0") ? "1" : "0")), (e) => e.status === 401);
  assert.equal(partnerFor(null), null);
  await assert.rejects(ex.transactions({}, { store: memoryStore() }), (e) => e.status === 401);

  const store = memoryStore();
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  for (let i = 0; i < 3; i++) {
    const req = "0x" + String(i).repeat(64);
    await store.insert({ id: `${req}_${(t0 + i * 3600_000).toString(36)}`, request_id: req, partner: i === 2 ? "other" : "acme", type: "direct", from_id: "ethereum", to_id: "bitcoin", amount_from: "1", amount_to: "1", payin_address: DEP, payout_address: BTC_ADDR, refund_address: ETH_ADDR, created_at: new Date(t0 + i * 3600_000).toISOString() });
  }
  const f = mockFetch([["/api/swap/deposit?request_id=", () => [200, { address: DEP, chain: "ethereum", token: "native", dest_chain: "bitcoin", buy_token: "btc", recipient: BTC_ADDR, deposits: [] }]]]);
  const r = (await ex.transactions({ startDate: "2026-12-01T00:00:00Z", endDate: "2026-12-02T00:00:00Z", limit: 1 }, { store, partner: "acme", fetchImpl: f })).body;
  assert.equal(r.total, 2);
  assert.equal(r.transactions.length, 1);
  assert.equal(r.nextOffset, 1);
  assert.equal(r.transactions[0].createdAt, "2026-12-01T00:00:00.000Z");
  const r2 = (await ex.transactions({ startDate: "1764547200", endDate: "2026-12-02", offset: 1 }, { store, partner: "acme", fetchImpl: f })).body;
  assert.equal(r2.transactions.length, 1);
  assert.equal(r2.nextOffset, null);
});

test("router: /exchange/v1 paths, aliases, header keys and structured 404s", async () => {
  const idx = await route("GET", "/exchange/v1", {}, {});
  assert.equal(idx.body.fee.bps, 85);
  const cur = await route("GET", "/exchange/v1/currencies", {}, {});
  assert.ok(cur.body.length >= 26);
  await assert.rejects(route("GET", "/exchange/v1/estimate", {}, {}, { "x-api-key": "qsx_acme_" + "0".repeat(40) }), (e) => e.status === 401);
  await assert.rejects(route("GET", "/exchange/v1/nothing", {}, {}), (e) => e.status === 404 && e.errors[0].code === "NOT_FOUND");
  await assert.rejects(route("GET", "/exchange/v1/exchange/by-id", { id: "bad" }, {}), (e) => e.errors[0].code === "NOT_FOUND");
  const ledger = await route("GET", "/v1/currencies", {}, {});
  assert.ok(!ledger.body.currencies.some((c) => c.id.startsWith("tron")), "Ledger API unchanged");
});
