// Local preview of the Live App UI with Ledger's Wallet API simulator instead of Ledger Wallet (not deployed).
// npm run dev:sim, then serve public/ and open /dev.html?api=https://ledger.tensorust.com
import { getSimulatorTransport, profiles } from "@ledgerhq/wallet-api-simulator";
import { deserializeAccount } from "@ledgerhq/wallet-api-core";
import { start } from "./main.js";

const a = (id, name, currency, address, balance, parentAccountId) => deserializeAccount({ id, name, currency, address, balance, spendableBalance: balance, blockHeight: 1, lastSyncDate: "2026-12-07T00:00:00", ...(parentAccountId ? { parentAccountId } : {}) });
const accounts = [
  a("btc-1", "Bitcoin 1", "bitcoin", "bc1qnaxajr8t42370mamx257kuxfq4z8w4j9hwqqnl", "5000000"),
  a("eth-1", "Ethereum 1", "ethereum", "0xb19c8FB898Cb41d20A7fC6c5319472CE27EF12B2", "300000000000000000"),
  a("eth-1-usdc", "USDC", "ethereum/erc20/usd__coin", "0xb19c8FB898Cb41d20A7fC6c5319472CE27EF12B2", "150000000", "eth-1"),
  a("sol-1", "Solana 1", "solana", "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw8CLSKcqQjEF", "2000000000"),
];
window.__signed = [];
const profile = {
  ...profiles.STANDARD,
  accounts,
  methods: (ctx) => ({
    ...profiles.STANDARD.methods(ctx),
    "transaction.signAndBroadcast": (p) => { window.__signed.push(p); return "0xsimulated" + window.__signed.length; },
  }),
};
start(() => getSimulatorTransport(profile), new URLSearchParams(location.search).get("api") ?? "");
