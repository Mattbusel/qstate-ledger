// Partner API keys for the exchange-provider API. A key names its partner and carries an HMAC of that name under
// EXCHANGE_KEY_SECRET, so keys are checked without a database:  qsx_<partner id>_<40 hex>.
// Keys are optional for currencies, limits, estimates, exchange creation and status (keyless use simply has no partner
// attribution); the reporting endpoint requires one. The partner id is passed to the qstate swap rail as `partner`, which
// pays the partner its revenue share of the 0.85% fee when the id is registered there.
import { createHmac, timingSafeEqual } from "node:crypto";
import { ExchangeError } from "./exchange-errors.js";

const ID = /^[a-z0-9][a-z0-9-]{1,31}$/;

function mac(secret, id) {
  return createHmac("sha256", secret).update(`qstate-exchange-partner:${id}`).digest("hex").slice(0, 40);
}

export function partnerKey(id, secret = process.env.EXCHANGE_KEY_SECRET) {
  if (!secret || secret.length < 32) throw new Error("EXCHANGE_KEY_SECRET must be set (at least 32 characters)");
  if (!ID.test(id)) throw new Error("partner id: lowercase letters, digits and dashes, 2-32 characters");
  return `qsx_${id}_${mac(secret, id)}`;
}

/** The API key a request carries: x-api-key, the ChangeNOW-style x-changenow-api-key header, or ?api_key=. */
export function keyFrom(headers = {}, query = {}) {
  const h = (n) => (typeof headers.get === "function" ? headers.get(n) : headers[n]) ?? null;
  return (h("x-api-key") ?? h("x-changenow-api-key") ?? query.api_key ?? query.apiKey ?? "").trim() || null;
}

/** Partner id for a key, null when no key was sent; a wrong key is an error rather than silently keyless. */
export function partnerFor(key, secret = process.env.EXCHANGE_KEY_SECRET) {
  if (!key) return null;
  const m = /^qsx_([a-z0-9][a-z0-9-]{1,31})_([0-9a-f]{40})$/.exec(key);
  if (!m || !secret) throw new ExchangeError(401, [{ code: "UNAUTHORIZED" }], "invalid API key");
  const want = Buffer.from(mac(secret, m[1]), "hex");
  const got = Buffer.from(m[2], "hex");
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new ExchangeError(401, [{ code: "UNAUTHORIZED" }], "invalid API key");
  return m[1];
}
