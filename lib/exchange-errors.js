// Structured errors for the exchange-provider API: every applicable error in one response, each a machine-readable code
// that names one condition.  { "error": "<first code>", "message": "...", "errors": [{ "code": "...", ...data }] }
//   CURRENCY_UNSUPPORTED   an asset is not offered (side: "from" | "to")
//   PAIR_UNSUPPORTED       both assets are offered but not this direction or pair
//   AMOUNT_INVALID         missing, malformed or zero amount
//   BELOW_LIMIT            amount under the minimum: sourceLimitAmount / destinationLimitAmount (native units, strings)
//                          and sourceLimit / destinationLimit (display units)
//   ABOVE_LIMIT            amount over the maximum, same fields
//   ADDRESS_INVALID        an address is not a valid address of an accepted format on that chain (field names it)
//   ADDRESS_BLOCKED        an address is on the OFAC SDN list (field names it when known)
//   REGION_UNSUPPORTED     the user's country (countryCode, when sent) is under comprehensive US sanctions
//   EXTRA_ID_UNSUPPORTED   a memo / destination tag was sent for a chain that has none
//   MISSING_FIELD          a required field is absent (field names it)
//   RATE_TYPE_UNSUPPORTED  rateType other than "float"
//   UNAUTHORIZED           invalid or missing partner API key
//   NOT_FOUND              unknown exchange id or route
//   TEMPORARILY_UNAVAILABLE  upstream busy or down; retryable: true. Retry the same request.
export class ExchangeError extends Error {
  constructor(status, errors, message) {
    super(message ?? errors.map((e) => e.message ?? e.code).join("; "));
    this.status = status;
    this.errors = errors;
  }

  body() {
    return { error: this.errors[0]?.code ?? "ERROR", message: this.message, errors: this.errors };
  }
}

/** HTTP status for a set of collected errors: 401 key, 403 sanctions, 404 unknown id or unsupported assets, 400 otherwise. */
export function statusFor(errors) {
  const codes = new Set(errors.map((e) => e.code));
  if (codes.has("UNAUTHORIZED")) return 401;
  if (codes.size === 1 && codes.has("NOT_FOUND")) return 404;
  if (codes.has("REGION_UNSUPPORTED") || codes.has("ADDRESS_BLOCKED")) return 403;
  if ([...codes].every((c) => c === "CURRENCY_UNSUPPORTED" || c === "PAIR_UNSUPPORTED")) return 404;
  return 400;
}
