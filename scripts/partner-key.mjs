// Issue an exchange-API partner key: EXCHANGE_KEY_SECRET=... node scripts/partner-key.mjs <partner-id>
// Register the same id in the qstate swap rail (QSWAP_PARTNERS on qstate-notary) with its share and wallet so the
// rail pays the revenue share.
import { partnerKey } from "../lib/partner-keys.js";

const id = process.argv[2];
if (!id) { console.error("usage: node scripts/partner-key.mjs <partner-id>"); process.exit(2); }
console.log(partnerKey(id));
