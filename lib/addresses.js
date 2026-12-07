// Address validation for the exchange-provider API. Addresses are decoded by each chain's rules (checksums included),
// never matched as strings, and every valid encoding of an accepted format is accepted:
//   bitcoin  P2PKH (1...), P2SH (3...), P2WPKH / P2WSH (bc1q..., bech32) and P2TR (bc1p..., bech32m); bech32 in either
//            case (an all-uppercase QR form is valid by BIP-173). Testnet addresses are refused.
//   evm      0x + 20 bytes hex in any case (the "0x" may be omitted). An EIP-55 mixed-case checksum is not verified.
//   solana   base58 of a 32-byte public key.
//   tron     base58check with the 0x41 prefix (T...), or the same account in Tron's hex form (41 + 20 bytes).
// Each result is the canonical form the qstate swap rail expects (lowercase bech32 and EVM hex, base58 for Tron).
import { createHash } from "node:crypto";

export const ADDRESS_FORMATS = {
  bitcoin: { accepted: ["P2PKH (1...)", "P2SH (3...)", "P2WPKH and P2WSH (bc1q..., bech32)", "P2TR taproot (bc1p..., bech32m)"], caseInsensitive: "bech32 forms (uppercase QR encoding accepted)", refused: ["testnet and signet (tb1..., m..., n..., 2...)", "silent payment addresses (sp1...)"] },
  evm: { accepted: ["0x + 40 hex characters, any case", "40 hex characters without 0x"], caseInsensitive: "yes (EIP-55 checksum casing is optional and not verified)", refused: ["ENS names and other name-service handles"] },
  solana: { accepted: ["base58-encoded 32-byte account address"], caseInsensitive: "no (base58 is case-sensitive)", refused: ["SNS (.sol) names"] },
  tron: { accepted: ["base58check T... address", "hex form 41 + 40 hex characters (optionally 0x-prefixed)"], caseInsensitive: "hex form only", refused: ["Tron testnet (Shasta/Nile) is not distinguishable by address; send mainnet addresses only"] },
};

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const sha256 = (b) => createHash("sha256").update(b).digest();

export function b58decode(s) {
  let x = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) return null;
    x = x * 58n + BigInt(i);
  }
  let hex = x === 0n ? "" : x.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  let lead = 0;
  for (const c of s) { if (c === "1") lead++; else break; }
  return Buffer.concat([Buffer.alloc(lead), Buffer.from(hex, "hex")]);
}

export function b58encode(buf) {
  let x = BigInt("0x" + (Buffer.from(buf).toString("hex") || "0"));
  let s = "";
  while (x > 0n) { s = B58[Number(x % 58n)] + s; x /= 58n; }
  for (const b of buf) { if (b === 0) s = "1" + s; else break; }
  return s;
}

/** base58check payload (version byte included) or null when the checksum fails. */
export function b58check(s) {
  const b = b58decode(s);
  if (!b || b.length < 5) return null;
  const payload = b.subarray(0, b.length - 4);
  return sha256(sha256(payload)).subarray(0, 4).equals(b.subarray(b.length - 4)) ? payload : null;
}

export function b58checkEncode(payload) {
  return b58encode(Buffer.concat([payload, sha256(sha256(payload)).subarray(0, 4)]));
}

// ------------------------------------------------------------------ bech32 / bech32m (BIP-173, BIP-350)
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32M = 0x2bc830a3;

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function bech32Decode(str) {
  if (str.length > 90 || (str !== str.toLowerCase() && str !== str.toUpperCase())) return null;
  const s = str.toLowerCase();
  const pos = s.lastIndexOf("1");
  if (pos < 1 || pos + 7 > s.length) return null;
  const hrp = s.slice(0, pos);
  const data = [];
  for (const c of s.slice(pos + 1)) {
    const d = CHARSET.indexOf(c);
    if (d < 0) return null;
    data.push(d);
  }
  const pm = polymod([...hrpExpand(hrp), ...data]);
  const encoding = pm === 1 ? "bech32" : pm === BECH32M ? "bech32m" : null;
  if (!encoding) return null;
  return { hrp, data: data.slice(0, -6), encoding };
}

function convertBits(data, from, to) {
  let acc = 0, bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  const maxAcc = (1 << (from + to - 1)) - 1;
  for (const v of data) {
    if (v < 0 || v >> from) return null;
    acc = ((acc << from) | v) & maxAcc;
    bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
  }
  if (bits >= from || ((acc << (to - bits)) & maxv)) return null;
  return out;
}

function segwit(addr) {
  const d = bech32Decode(addr);
  if (!d || d.hrp !== "bc" || !d.data.length) return null;
  const version = d.data[0];
  if (version > 16) return null;
  const program = convertBits(d.data.slice(1), 5, 8);
  if (!program || program.length < 2 || program.length > 40) return null;
  if (version === 0 && program.length !== 20 && program.length !== 32) return null;
  if ((version === 0) !== (d.encoding === "bech32")) return null;
  return addr.toLowerCase();
}

// ------------------------------------------------------------------ per chain
function bitcoin(s) {
  if (/^bc1/i.test(s)) return segwit(s);
  const p = b58check(s);
  if (!p || p.length !== 21 || (p[0] !== 0x00 && p[0] !== 0x05)) return null;
  return s;
}

function evm(s) {
  const m = /^(0x)?([0-9a-fA-F]{40})$/.exec(s);
  return m ? `0x${m[2].toLowerCase()}` : null;
}

function solana(s) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return null;
  const b = b58decode(s);
  return b && b.length === 32 ? s : null;
}

function tron(s) {
  const hex = /^(0x)?(41[0-9a-fA-F]{40})$/.exec(s);
  if (hex) return b58checkEncode(Buffer.from(hex[2], "hex"));
  const p = b58check(s);
  return p && p.length === 21 && p[0] === 0x41 ? s : null;
}

const BY_KIND = { bitcoin, evm, solana, tron };

/** Canonical address for a chain kind, or null when it is not a valid address of an accepted format. */
export function normalizeAddress(kind, address) {
  const s = String(address ?? "").trim();
  if (!s) return null;
  const f = BY_KIND[kind];
  return f ? f(s) : null;
}
