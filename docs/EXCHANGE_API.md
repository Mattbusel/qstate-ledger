# qstate swap exchange-provider API (v1)

Base URL: `https://exchange.tensorust.com/api/exchange/v1`. Operator: Tensorust LLC. Support: mattbusel@tensorust.com.

This is an instant-exchange provider API for wallets and exchange aggregators. The user sends coin A to a single-use deposit address and receives coin B at their own address. Parameter and field names follow ChangeNOW API v2 (`fromCurrency`/`fromNetwork`, `fromAmount`/`toAmount`, `address`, `refundAddress`, `type: direct|reverse`, `payinAddress`, the status words), so an existing ChangeNOW-style client maps over with few changes.

## Model

- **Settlement.** Every exchange is a single-use [Relay](https://relay.link) deposit address, created through the qstate swap rail (`https://qstate.tensorust.com/api/swap/deposit`).
- **Non-custodial.** The deposit address belongs to Relay's protocol, and Relay's solver delivers to the payout address. A deposit that cannot be filled goes back to `refundAddress`. Tensorust never holds user funds, so users need no account and no KYC.
- **Screening.** Payout and refund addresses are screened against the OFAC SDN list on every exchange. A match is refused with `ADDRESS_BLOCKED`.
- **Rate.** Floating only. A direct exchange converts at the rate when the deposit arrives. A reverse exchange (`toAmount`) is an exact-output address: the user sends exactly `fromAmount` once and receives exactly `toAmount`. A smaller deposit is refunded; a larger one is filled and the surplus refunded.
- **Fee.** 0.85%, already inside every quoted `toAmount`. Tensorust adds no other charge. Network costs are inside the quote too (`networkFee`).
- **Receipt.** Every filled exchange gets a post-quantum notary receipt (ML-DSA-87 + SLH-DSA-SHAKE-256f), returned as `pqReceipt` in the status.

## Assets and identifiers

`GET /currencies` lists every asset in the same identifiers the order endpoints accept. Any of these forms identifies an asset:

| Form | Example |
|---|---|
| ticker + network | `fromCurrency=usdt&fromNetwork=trx` |
| one-word ticker | `fromCurrency=usdttrc20`, `usdcbase`, `etharb`, `btc` |
| asset id | `from=base/erc20/usd_coin` (Ledger CAL ids) |
| EVM chainId + contract | `fromNetwork=8453&fromContract=0x8335...2913` (contract matched case-insensitively) |

Networks: `btc`, `eth` (1), `base` (8453), `arbitrum` (42161), `op` (10), `matic` (137), `bsc` (56), `avaxc` (43114), `linea` (59144), `sol`, `trx`. A numeric EVM chainId is accepted anywhere a network is.

Assets: BTC; ETH on Ethereum, Base, Arbitrum, OP Mainnet and Linea; USDC and USDT on Ethereum, Arbitrum, Polygon, BNB Chain and Solana; USDC on Base and OP Mainnet; DAI and WBTC on Ethereum; BNB; SOL; TRX and USDT on Tron; POL and AVAX.

POL, AVAX and WBTC are output only (`send: false`), because Relay deposit addresses take major assets only. `GET /pairs` lists every offered direction.

## Amounts

- **Requests** accept display units (`fromAmount=0.5`, which may be a number or a string, and exponent notation is accepted) or native integer units (`fromAmountBase=500000000000000000`).
- **Responses** carry both: display numbers (`fromAmount`, `toAmount`, as ChangeNOW does) and native integer strings (`fromAmountBase`, `toAmountBase`).
- **Rounding.** Display amounts are truncated to the asset's decimals.

## Addresses

Addresses are decoded by each chain's rules, checksums included. Every encoding of an accepted format is accepted.

| Chain | Accepted | Refused |
|---|---|---|
| Bitcoin | P2PKH `1...`, P2SH `3...`, P2WPKH and P2WSH `bc1q...` (bech32), P2TR `bc1p...` (bech32m). Bech32 is case-insensitive, so the all-uppercase QR form is accepted. | testnet, signet, silent-payment addresses |
| EVM | `0x` + 40 hex in any case; the `0x` may be omitted. An EIP-55 checksum is not verified. | ENS names |
| Solana | base58 of a 32-byte key | SNS names |
| Tron | base58check `T...`, or the hex form `41...` of the same account | |

None of the networks uses a memo or destination tag. A non-empty `extraId` is refused with `EXTRA_ID_UNSUPPORTED`.

## Endpoints

| Method and path | Purpose | Key |
|---|---|---|
| `GET /` | service description (JSON) | no |
| `GET /currencies` | assets | no |
| `GET /pairs` | offered directions | no |
| `GET /limits?fromCurrency&fromNetwork&toCurrency&toNetwork` | min and max in both assets, native and display (aliases `/min-amount`, `/range`) | no |
| `GET /estimate?...&fromAmount=` or `...&toAmount=&type=reverse` | quote (alias `/estimated-amount`) | optional |
| `POST /exchange` | create an exchange: returns `id` and `payinAddress` (alias `/exchanges`) | optional |
| `GET /exchange/{id}` | status (alias `/exchange/by-id?id=`) | no |
| `GET /transactions?startDate&endDate&limit&offset` | partner report | required |

User-facing status page: `https://exchange.tensorust.com/order/{id}` (also returned as `statusUrl`).

### Create

```http
POST /api/exchange/v1/exchange
content-type: application/json
x-api-key: qsx_<partner>_<key>          (optional)

{ "fromCurrency": "eth", "fromNetwork": "eth", "toCurrency": "btc", "toNetwork": "btc",
  "fromAmount": "0.5", "address": "bc1q...", "refundAddress": "0x...", "userId": "your-order-ref" }
```

The response contains:

- `id`, `status: "waiting"`, `payinAddress`, `payinAmountExact` (true for `type: reverse`)
- `fromAmount`/`toAmount` and their `...Base` forms, `toAmountMinBase`
- `payoutAddress` and `refundAddress` in canonical form
- `createdAt`, `validUntil`
- `fee`, `statusUrl`, `trackUrl`, `instructions`, `disclosure`

`refundAddress` is required, and must be an address on the deposit chain.

### Status values

| `status` | `statusGroup` | Meaning |
|---|---|---|
| `waiting` | `pending` | no deposit yet |
| `confirming` | `confirming` | deposit seen, confirming |
| `exchanging` | `processing` | converting |
| `sending` | `withdrawing` | payout in flight |
| `finished` | `complete` | delivered (`payoutHash`, `amountTo`, `finishedAt`) |
| `refunded` | `refunded` | returned to `refundAddress` (`refundHash`) |
| `failed` | `failed` | failed (`failReason`) |
| `expired` | `expired` | no deposit within 24 hours |

### Errors

Every applicable error comes back in one response, each with a machine-readable code:

```json
{ "error": "BELOW_LIMIT", "message": "...",
  "errors": [ { "code": "BELOW_LIMIT", "sourceLimitAmount": "3460000000000000", "destinationLimitAmount": "9960000",
                "sourceLimit": "0.00346", "destinationLimit": "9.96" } ] }
```

| Code | HTTP | Meaning |
|---|---|---|
| `CURRENCY_UNSUPPORTED` | 404 | an asset is not offered (`side`) |
| `PAIR_UNSUPPORTED` | 404 | no route for this direction |
| `AMOUNT_INVALID` | 400 | missing, malformed or zero amount |
| `BELOW_LIMIT` / `ABOVE_LIMIT` | 400 | outside the limits. `sourceLimitAmount` and `destinationLimitAmount` give the limit in native units of each asset; `sourceLimit` and `destinationLimit` give it in display units. |
| `ADDRESS_INVALID` | 400 | not a valid address of an accepted format (`field`) |
| `ADDRESS_BLOCKED` | 403 | on the OFAC SDN list |
| `REGION_UNSUPPORTED` | 403 | optional `countryCode` (and `stateCode`) is under comprehensive US sanctions: CU, IR, KP, SY, Crimea, Sevastopol, Donetsk, Luhansk |
| `EXTRA_ID_UNSUPPORTED` | 400 | a memo was sent |
| `MISSING_FIELD` | 400 | `field` names it |
| `RATE_TYPE_UNSUPPORTED` | 400 | only `float` is offered |
| `ORDER_REJECTED` | 400 | the route refused this order (message says why) |
| `UNAUTHORIZED` | 401 | invalid partner key |
| `NOT_FOUND` | 404 | unknown id or path |
| `TEMPORARILY_UNAVAILABLE` | 503 | `retryable: true`; retry the same request |

Limits: about $10 minimum ($25 when Bitcoin is on either side). The maximum is the lower of $250,000 and Relay's per-pair maximum.

## Partners

Partner keys are issued by Tensorust (mattbusel@tensorust.com). A key attributes exchanges to the partner for two purposes: the reporting endpoint, and the revenue share. The share is up to half of the 0.85% fee, as agreed per partner.

- **The user's cost does not change.** The share comes out of Tensorust's fee.
- **On-chain payment.** Where the partner names an EVM wallet, the rail splits the fee in Relay's app fees, so the partner's share is credited on each swap.
- **Ledger payment.** Otherwise the share accrues in the rail's public partner ledger (`https://qstate.tensorust.com/api/swap/partners?id=<id>`) and Tensorust pays it in USDC at least monthly.

Send the key as `x-api-key`. The ChangeNOW-style `x-changenow-api-key` header and `?api_key=` also work.

`GET /transactions` returns the partner's exchanges created in `[startDate, endDate)`:

- **Dates:** ISO 8601 or unix seconds.
- **Order and paging:** oldest first, `limit` up to 100, `offset` for paging.
- **Each record:** the status record above (creation date, completion date, both assets with chain, EVM chainId and contract, native amounts, addresses, tx hashes) plus `externalId` (your `userId`).
