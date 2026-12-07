// The signed swap payload Ledger's Exchange app checks on the signer (SWAP_NG flow):
//   payload   = base64url(protobuf ledger_swap.NewTransactionResponse)
//   signature = base64url(r || s), ECDSA-SHA256 over the ASCII string "." + payload (a JWS with an empty protected header)
// Field numbers and size limits: LedgerHQ/app-exchange src/proto/protocol.proto and hw-app-exchange SwapUtils.ts.
// The protobuf encoder is hand-written (strings and bytes only) so the signing path has no dependencies.
import { createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { ApiError, amountBytes } from "./units.js";

const enc = new TextEncoder();

// [field number, name, kind, max content bytes] in proto field order.
export const FIELDS = [
  [1, "payin_address", "string", 150],
  [2, "payin_extra_id", "string", 19],
  [3, "refund_address", "string", 150],
  [4, "refund_extra_id", "string", 19],
  [5, "payout_address", "string", 150],
  [6, "payout_extra_id", "string", 19],
  [7, "currency_from", "string", 9],
  [8, "currency_to", "string", 9],
  [9, "amount_to_provider", "bytes", 16],
  [10, "amount_to_wallet", "bytes", 16],
  [11, "device_transaction_id", "string", 10],
  [12, "device_transaction_id_ng", "bytes", 32],
];

function varint(n) {
  const out = [];
  let v = n >>> 0;
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
  return out;
}

/** proto3 binary encoding of NewTransactionResponse. Empty fields are omitted, as proto3 serializers do. */
export function encodeNewTransactionResponse(msg) {
  const parts = [];
  for (const [num, name, kind, max] of FIELDS) {
    const v = msg[name];
    if (v == null) continue;
    const bytes = kind === "string" ? enc.encode(String(v)) : Uint8Array.from(v);
    if (bytes.length === 0) continue;
    if (bytes.length > max) throw new ApiError(400, "PAYLOAD_FIELD_TOO_LONG", `${name} is ${bytes.length} bytes, the Exchange app accepts at most ${max}`);
    parts.push(Uint8Array.from([(num << 3) | 2, ...varint(bytes.length)]), bytes);
  }
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Decoder for tests and for anyone checking a payload by hand. */
export function decodeNewTransactionResponse(buf) {
  const b = Uint8Array.from(buf);
  const out = {};
  let i = 0;
  const dec = new TextDecoder();
  while (i < b.length) {
    const tag = b[i++];
    const num = tag >> 3, wire = tag & 7;
    if (wire !== 2) throw new Error(`unexpected wire type ${wire}`);
    let len = 0, shift = 0, x;
    do { x = b[i++]; len |= (x & 0x7f) << shift; shift += 7; } while (x & 0x80);
    const val = b.slice(i, i + len);
    i += len;
    const f = FIELDS.find((f) => f[0] === num);
    if (!f) continue;
    out[f[1]] = f[2] === "string" ? dec.decode(val) : val;
  }
  return out;
}

export const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** A KeyObject for a raw secp256k1 private key (32-byte hex). */
export function privateKeyFromHex(hex) {
  const d = Buffer.from(String(hex).trim().replace(/^0x/, ""), "hex");
  if (d.length !== 32) throw new Error("signing key must be 32 bytes of hex");
  // SEC1 DER for an EC private key on secp256k1 (OID 1.3.132.0.10) without the optional public key.
  const der = Buffer.concat([
    Buffer.from("302e0201010420", "hex"), d,
    Buffer.from("a00706052b8104000a", "hex"),
  ]);
  return createPrivateKey({ key: der, format: "der", type: "sec1" });
}

/** Uncompressed public key (04 || x || y) hex for a private key, the form Ledger asks providers to send. */
export function publicKeyHex(priv) {
  const jwk = createPublicKey(priv).export({ format: "jwk" });
  return "04" + Buffer.from(jwk.x, "base64url").toString("hex").padStart(64, "0") + Buffer.from(jwk.y, "base64url").toString("hex").padStart(64, "0");
}

/** Sign a protobuf payload for the SWAP_NG flow. Returns { payload, signature } as Ledger's /swap response carries them. */
export function signPayload(pbBytes, priv) {
  const payload = b64url(pbBytes);
  const sig = nodeSign("sha256", Buffer.from("." + payload, "ascii"), { key: priv, dsaEncoding: "ieee-p1363" });
  return { payload, signature: b64url(sig) };
}

/** Verify { payload, signature } against an uncompressed secp256k1 public key hex: what the Exchange app does on the signer. */
export function verifyPayload({ payload, signature }, pubHex) {
  const pub = Buffer.from(pubHex, "hex");
  const key = createPublicKey({ key: { kty: "EC", crv: "secp256k1", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33, 65).toString("base64url") }, format: "jwk" });
  return nodeVerify("sha256", Buffer.from("." + payload, "ascii"), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
}

/** Build the NewTransactionResponse message for a deposit-address swap. */
export function swapMessage({ payinAddress, refundAddress, payoutAddress, refundExtraId, payoutExtraId, currencyFrom, currencyTo, amountToProvider, amountToWallet, nonceHex }) {
  const nonce = Buffer.from(String(nonceHex ?? "").replace(/^0x/, ""), "hex");
  if (nonce.length === 0 || nonce.length > 32) throw new ApiError(400, "INVALID_NONCE", "nonce must be the hex device transaction id (up to 32 bytes)");
  return {
    payin_address: payinAddress,
    refund_address: refundAddress,
    refund_extra_id: refundExtraId ?? "",
    payout_address: payoutAddress,
    payout_extra_id: payoutExtraId ?? "",
    currency_from: currencyFrom,
    currency_to: currencyTo,
    amount_to_provider: amountBytes(amountToProvider),
    amount_to_wallet: amountBytes(amountToWallet),
    device_transaction_id_ng: nonce,
  };
}
