# qstate swap for Ledger Wallet

Cross-chain swaps inside Ledger Wallet, signed on the user's Ledger.

- Native Swap provider API: `https://ledger.tensorust.com/v1` (Ledger's swap spec, non-KYC, float rate).
- Discover Live App: `https://ledger.tensorust.com/`, manifest at `/manifest.json`.
- Non-custodial: the user sends a plain transfer to a single-use Relay deposit address.
- Fee: 0.85% to Tensorust LLC, inside every quote and shown before signing.
- OFAC screening on payout and refund addresses.

```sh
npm ci && npm test && npm run build
curl -X POST https://ledger.tensorust.com/v1/quote -H 'content-type: application/json' -d '{"from":"bitcoin","to":"ethereum/erc20/usd__coin","amount":"0.01"}'
```

Details, payload format, keys and tests: [docs/DETAILS.md](docs/DETAILS.md). Terms: [ledger.tensorust.com/terms.html](https://ledger.tensorust.com/terms.html).
