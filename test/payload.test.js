import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { decodeNewTransactionResponse, encodeNewTransactionResponse, privateKeyFromHex, publicKeyHex, signPayload, swapMessage, verifyPayload } from "../lib/payload.js";
import { amountBytes, fromBase, toBase } from "../lib/units.js";

const KEY = "1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020101";

test("units: decimal <-> base units", () => {
  assert.equal(toBase("1", 8), 100000000n);
  assert.equal(toBase("0.000001", 6), 1n);
  assert.equal(toBase("2.50", 18), 2500000000000000000n);
  assert.equal(fromBase(2500000000000000000n, 18), "2.5");
  assert.equal(fromBase(1n, 6), "0.000001");
  assert.equal(fromBase(0n, 6), "0");
  assert.throws(() => toBase("0.0000001", 6));
  assert.throws(() => toBase("-1", 6));
  assert.throws(() => toBase("1e5", 6));
  assert.throws(() => toBase("0", 6));
});

test("amount bytes: 16-byte big endian as in Ledger's docs", () => {
  const b = amountBytes(100000000n); // 1 BTC
  assert.equal(b.length, 16);
  assert.deepEqual([...b.slice(12)], [0x05, 0xf5, 0xe1, 0x00]);
  assert.deepEqual([...amountBytes(2000000000000000000n).slice(8)], [0x1b, 0xc1, 0x6d, 0x67, 0x4e, 0xc8, 0x00, 0x00]);
  assert.throws(() => amountBytes(1n << 128n));
});

test("protobuf: field numbers and round trip", () => {
  const nonce = "aa".repeat(32);
  const msg = swapMessage({
    payinAddress: "0x1e3C42114FC79D2E1Cb7E78334e9Eb47Cd5922C1",
    refundAddress: "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D",
    payoutAddress: "bc1qnaxajr8t42370mamx257kuxfq4z8w4j9hwqqnl",
    currencyFrom: "ETH", currencyTo: "BTC",
    amountToProvider: 100000000000000000n, amountToWallet: 323456n, nonceHex: nonce,
  });
  const pb = encodeNewTransactionResponse(msg);
  // first field: payin_address, tag (1 << 3) | 2 = 0x0a, length 42
  assert.equal(pb[0], 0x0a);
  assert.equal(pb[1], 42);
  const d = decodeNewTransactionResponse(pb);
  assert.equal(d.payin_address, msg.payin_address);
  assert.equal(d.payout_address, msg.payout_address);
  assert.equal(d.currency_from, "ETH");
  assert.equal(d.currency_to, "BTC");
  assert.equal(Buffer.from(d.device_transaction_id_ng).toString("hex"), nonce);
  assert.equal(BigInt("0x" + Buffer.from(d.amount_to_wallet).toString("hex")), 323456n);
  assert.equal(d.refund_extra_id, undefined); // empty strings are omitted like proto3 serializers do
});

test("protobuf: enforces the Exchange app field limits", () => {
  const base = { payinAddress: "x", refundAddress: "y", payoutAddress: "z", currencyFrom: "ETH", currencyTo: "BTC", amountToProvider: 1n, amountToWallet: 1n, nonceHex: "01" };
  assert.throws(() => encodeNewTransactionResponse(swapMessage({ ...base, currencyFrom: "TOOLONGTICK" })), /currency_from/);
  assert.throws(() => encodeNewTransactionResponse(swapMessage({ ...base, payinAddress: "a".repeat(151) })), /payin_address/);
  assert.throws(() => swapMessage({ ...base, nonceHex: "" }));
});

test("signature: ES256K over '.' + base64url payload, raw r||s, verifies with the public key", () => {
  const priv = privateKeyFromHex(KEY);
  const pub = publicKeyHex(priv);
  assert.match(pub, /^04[0-9a-f]{128}$/);
  const pb = encodeNewTransactionResponse(swapMessage({ payinAddress: "a", refundAddress: "b", payoutAddress: "c", currencyFrom: "ETH", currencyTo: "BTC", amountToProvider: 5n, amountToWallet: 6n, nonceHex: "11".repeat(32) }));
  const sig = signPayload(pb, priv);
  assert.match(sig.payload, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(sig.signature, "base64url").length, 64);
  assert.ok(verifyPayload(sig, pub));
  assert.ok(!verifyPayload({ ...sig, payload: sig.payload.slice(0, -2) + "AA" }, pub));
  const other = generateKeyPairSync("ec", { namedCurve: "secp256k1" }).publicKey.export({ format: "jwk" });
  const otherHex = "04" + Buffer.from(other.x, "base64url").toString("hex") + Buffer.from(other.y, "base64url").toString("hex");
  assert.ok(!verifyPayload(sig, otherHex));
});
