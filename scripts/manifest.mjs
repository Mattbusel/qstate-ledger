// Writes public/manifest.json, the Live App manifest Ledger Wallet loads (schema: https://live-app-catalog.ledger.com/schema.json).
// Usage: node scripts/manifest.mjs [baseUrl]   (default https://ledger.tensorust.com)
import { writeFileSync } from "node:fs";
import { CURRENCIES } from "../lib/currencies.js";

const base = (process.argv[2] ?? process.env.LIVE_APP_URL ?? "https://ledger.tensorust.com").replace(/\/$/, "");

export function manifest(url = base) {
  return {
    $schema: "https://live-app-catalog.ledger.com/schema.json",
    id: "qstate-swap",
    author: "Tensorust LLC",
    name: "qstate swap",
    url: `${url}/`,
    homepageUrl: "https://qstate.tensorust.com/#swap",
    supportUrl: `${url}/terms.html`,
    icon: `${url}/icon.png`,
    platforms: ["desktop", "ios", "android"],
    apiVersion: "^2.0.0",
    manifestVersion: "2",
    branch: "stable",
    categories: ["swap", "bridge", "defi"],
    currencies: CURRENCIES.map((c) => c.id),
    content: {
      cta: { en: "Swap" },
      subtitle: { en: "Cross-chain swaps, signed on your Ledger" },
      shortDescription: { en: "Swap BTC, ETH, SOL and stablecoins across chains with a plain transfer you approve on your Ledger." },
      description: {
        en: "qstate swap converts between your Ledger accounts across Bitcoin, Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Linea and Solana. You send to a single-use Relay deposit address with a plain transfer you approve on your signer: no contract approvals, nothing to blind-sign. Relay's solver delivers to the account you pick and refunds a deposit that cannot fill. Tensorust LLC charges 0.85% per swap, included in the quote. Payout and refund addresses are screened against the OFAC SDN list.",
      },
    },
    permissions: ["account.list", "currency.list", "transaction.signAndBroadcast", "wallet.info"],
    domains: ["https://"],
    visibility: "complete",
  };
}

if (process.argv[1]?.endsWith("manifest.mjs")) {
  writeFileSync(new URL("../public/manifest.json", import.meta.url), JSON.stringify(manifest(), null, 2) + "\n");
  console.log(`public/manifest.json -> ${base}/`);
}
