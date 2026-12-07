# qstate swap for Ledger Wallet: details

Swaps inside Ledger Wallet, signed on the user's Ledger, routed through the [qstate swap](https://qstate.tensorust.com/#swap) rail. Two integrations share one backend:

1. **Native Swap provider** ([Ledger spec](https://developers.ledger.com/docs/ledger-live/exchange/swap)): Ledger Wallet's swap screen asks `/v1/quote`, opens nothing extra (non-KYC, pure API), calls `/v1/swap/float` for a signed payload, and the user approves the payin transfer in Ledger's Exchange app. Base URL: `https://ledger.tensorust.com/v1` (production key) and `https://ledger.tensorust.com/test/v1` (test key).
2. **Discover Live App** ([Wallet API](https://developers.ledger.com/docs/ledger-live/discover/getting-started)): `https://ledger.tensorust.com/`, manifest at [`/manifest.json`](https://ledger.tensorust.com/manifest.json). The user picks two of their accounts, sees the quote and fee, and signs a plain transfer to a deposit address with `transaction.signAndBroadcast`.

Every swap is a single-use [Relay](https://relay.link) deposit address created through the qstate swap rail:

- **Non-custodial.** The deposit address belongs to Relay's protocol, Relay's solver delivers to the payout address, and a deposit that cannot fill is refunded to the refund address. Neither Tensorust nor Ledger holds funds.
- **Nothing to blind-sign.** The signer sees a transfer of the exact amount to the deposit address, with no contract call and no token approval.
- **Fee disclosed.** Tensorust LLC charges 0.85% per swap through Relay's app-fee parameter. It is inside the quoted output, returned as `providerFees`, and shown in the Live App before signing.
- **Compliance.** The rail screens payout and refund addresses against the OFAC SDN list (blocked: HTTP 451 `REGION_RESTRICTED_ERROR`) and issues a post-quantum notary receipt for every filled deposit.

## Provider API

Implements [`swap-provider-openapi.yml`](https://developers.ledger.com/exchange/openapi/swap-provider-openapi.yml).

| Endpoint | Notes |
| --- | --- |
| `GET /currencies` | Ledger CAL ids (`bitcoin`, `ethereum/erc20/usd__coin`, `solana/spl/epjf...`), with `blockchain`, `chainId` and `contract`. |
| `GET /pairs` | Every routable permutation, `tradeMethod: ["float"]`. POL, AVAX and WBTC are outputs only (Relay deposit addresses take major tokens), and SOL to BTC has no route. |
| `POST /quote` | Relay deposit-address price with the fee included. `providerFees` and `payoutNetworkFees` are in the output currency. `referralFees` is `0`. Minimum about $10 (`FROM_CURRENCY_MINIMUM_AMOUNT_ERROR` with `minRequiredAmount`). |
| `POST /swap/float` | Creates the deposit address on the rail and returns `swapId`, `payinAddress` and `providerSig {payload, signature}`. |
| `POST /swap/fixed` | Not offered: deposit-address routes float. |
| `GET /status?swapId=` | `PENDING`, `FINISHED`, `REFUNDED`, `EXPIRED` (no deposit after 24 h) or `UNKNOWN`, with payin and payout hashes. |

### Payload and signature (SWAP_NG)

- `payload` = base64url(protobuf `ledger_swap.NewTransactionResponse`): payin, refund and payout addresses, `currency_from`/`currency_to` (Ledger's tickers from `payloadCurrencyFrom`/`payloadCurrencyTo`), `amount_to_provider` and `amount_to_wallet` as 16-byte big-endian integers, and `device_transaction_id_ng` = the device nonce.
- `signature` = base64url(r ‖ s), ECDSA-SHA256 over the ASCII string `"." + payload` (a JWS with an empty protected header), on secp256k1.
- Public keys: [`/.well-known/ledger-swap-keys`](https://ledger.tensorust.com/.well-known/ledger-swap-keys) (one production key, one test key).

## Tests

- `npm test`: protobuf encoding and field limits, signature verification, every endpoint against stubbed Relay and rail responses, and the Live App flow against Ledger's [Wallet API simulator](https://developers.ledger.com/docs/ledger-live/discover/integration/wallet-api/simulator/introduction) (ETH, BTC and Solana SPL transfers, amount and balance checks).
- `.github/workflows/speculos.yml`: builds Ledger's Exchange app (test CAL key) and Ethereum app, then [`speculos/test_swap_ng.py`](../speculos/test_swap_ng.py) runs the whole device flow on an emulated Nano S+. It enrolls our key as the partner, feeds the payload and signature from the real `/swap/float` handler, has the Ethereum app check payout and refund addresses, accepts the review (screens uploaded as an artifact), and checks that the Ethereum app signs the payin transfer to the deposit address from the user's key.
  Last run on an emulated Nano S+ (ETH to USDC, 0.1 ETH):

  ![Exchange app review of a qstate swap on Nano S+](device-review-nanosp.png)
- The CI workflow validates `public/manifest.json` against [Ledger's catalog schema](https://live-app-catalog.ledger.com/schema.json).

## Run and deploy

```sh
npm ci && npm test && npm run build   # build writes public/manifest.json and public/app.js
vercel deploy --prod
```

Environment: `RELAY_API_KEY`, `LEDGER_SWAP_PROD_PRIVATE_KEY`, `LEDGER_SWAP_TEST_PRIVATE_KEY` (32-byte hex), optional `LEDGER_PARTNER_ID` (a qstate swap partner id for revenue share), `QSTATE_RAIL_URL`, `QSWAP_FEE_BPS`, `LEDGER_MIN_USD`.

To preview the Live App UI with Ledger's Wallet API simulator instead of Ledger Wallet: `npm run dev:sim`, serve `public/`, open `/dev.html?api=https://ledger.tensorust.com`.

To try the Live App in Ledger Wallet: Settings > About, click the version ten times, then Developer > Add a local app and pick `public/manifest.json`.

Operated by Tensorust LLC. Terms and support: [ledger.tensorust.com/terms.html](https://ledger.tensorust.com/terms.html), mattbusel@tensorust.com. MIT license.
