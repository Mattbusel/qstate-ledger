// Decimal amounts (what Ledger's swap API sends: "0.5") <-> integer base units (what chains and Relay use: "500000000000000000").
// BigInt only: no floating point touches an amount that ends up in a signed payload.

export class ApiError extends Error {
  constructor(status, messageKey, message, additionalFields) {
    super(message);
    this.status = status;
    this.messageKey = messageKey;
    this.additionalFields = additionalFields;
  }
}

/** "1.5" with 6 decimals -> 1500000n. Rejects negatives, exponents and more decimals than the asset has. */
export function toBase(amount, decimals) {
  const s = String(amount ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new ApiError(400, "INVALID_AMOUNT", `amount must be a positive decimal string, got "${s}"`);
  const [int, frac = ""] = s.split(".");
  const trimmed = frac.replace(/0+$/, "");
  if (trimmed.length > decimals) throw new ApiError(400, "INVALID_AMOUNT", `amount has more than ${decimals} decimals`);
  const v = BigInt(int + trimmed.padEnd(decimals, "0"));
  if (v <= 0n) throw new ApiError(400, "INVALID_AMOUNT", "amount must be greater than zero");
  return v;
}

/** 1500000n with 6 decimals -> "1.5". */
export function fromBase(base, decimals) {
  const v = BigInt(base);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const s = a.toString().padStart(decimals + 1, "0");
  const int = s.slice(0, s.length - decimals) || "0";
  const frac = decimals ? s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return (neg ? "-" : "") + (frac ? `${int}.${frac}` : int);
}

/** A 16-byte big-endian unsigned array, the encoding Ledger's swap docs give for amount_to_provider / amount_to_wallet. */
export function amountBytes(base) {
  let v = BigInt(base);
  if (v < 0n) throw new Error("negative amount");
  if (v >= 1n << 128n) throw new ApiError(400, "INVALID_AMOUNT", "amount does not fit the 16-byte payload field");
  const out = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}
