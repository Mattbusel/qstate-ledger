// Live App flow, kept free of DOM code so the Wallet API simulator can drive it in tests.
//   1. list the user's Ledger accounts in supported currencies (Wallet API account.list)
//   2. quote the swap (/app/quote: Relay deposit-address price with Tensorust's 0.85% fee inside)
//   3. create the order (/app/order: a single-use deposit address on the qstate swap rail, payout = the user's TO account,
//      refund = the user's FROM account)
//   4. the user signs a plain transfer of the amount to the deposit address on their Ledger
//      (Wallet API transaction.signAndBroadcast); no contract call, no token approval, nothing to blind-sign
//   5. poll /app/status until the swap is FINISHED or REFUNDED
import BigNumber from "bignumber.js";
import { CURRENCIES, currency } from "../lib/currencies.js";
import { toBase } from "../lib/units.js";

export const SUPPORTED_IDS = CURRENCIES.map((c) => c.id);

export async function loadAccounts(client) {
  const accounts = await client.account.list({ currencyIds: SUPPORTED_IDS });
  return accounts.filter((a) => currency(a.currency));
}

/** The Wallet API transaction that pays `amountBase` of the account's currency to `recipient`. */
export function buildTransfer(account, recipient, amountBase) {
  const c = currency(account.currency);
  if (!c) throw new Error(`unsupported currency ${account.currency}`);
  const amount = new BigNumber(String(amountBase));
  if (c.family === "bitcoin") return { family: "bitcoin", amount, recipient };
  if (c.family === "solana") {
    return c.type === "token"
      ? { family: "solana", amount, recipient, model: { kind: "token.transfer", uiState: { subAccountId: account.id } } }
      : { family: "solana", amount, recipient, model: { kind: "transfer", uiState: {} } };
  }
  return { family: "ethereum", amount, recipient };
}

export function makeApi(base = "", fetchImpl = (...a) => fetch(...a)) {
  async function call(path, init) {
    const r = await fetchImpl(`${base}${path}`, init);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.message ?? `HTTP ${r.status}`); e.messageKey = j.messageKey; e.additionalFields = j.additionalFields; throw e; }
    return j;
  }
  const post = (path, body) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return {
    quote: (from, to, amount) => post("/app/quote", { from, to, amount }),
    order: (o) => post("/app/order", o),
    status: (swapId) => call(`/app/status?swapId=${encodeURIComponent(swapId)}`),
  };
}

/** Steps 3 and 4: create the order, then have the user sign the deposit transfer on their Ledger. */
export async function execute(client, api, { fromAccount, toAccount, amount }) {
  const from = currency(fromAccount.currency);
  const to = currency(toAccount.currency);
  if (!from || !to) throw new Error("unsupported account");
  const base = toBase(amount, from.decimals);
  if (fromAccount.spendableBalance != null && new BigNumber(fromAccount.spendableBalance).lt(base.toString())) throw new Error(`not enough ${from.ticker} in ${fromAccount.name}`);
  const order = await api.order({ from: from.id, to: to.id, amount: String(amount), refundAddress: fromAccount.address, payoutAddress: toAccount.address });
  if (order.sendBase !== base.toString()) throw new Error("order amount does not match the requested amount");
  const tx = buildTransfer(fromAccount, order.depositAddress, order.sendBase);
  const txHash = await client.transaction.signAndBroadcast(fromAccount.id, tx);
  return { order, txHash };
}

export async function waitForStatus(api, swapId, { onUpdate = () => {}, intervalMs = 10000, maxMs = 3 * 3600 * 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const until = Date.now() + maxMs;
  for (;;) {
    let s;
    try { s = await api.status(swapId); onUpdate(s); } catch (e) { onUpdate({ status: "PENDING", error: e.message }); }
    if (s && ["FINISHED", "REFUNDED", "EXPIRED", "UNKNOWN"].includes(s.status)) return s;
    if (Date.now() > until) return s ?? { status: "PENDING" };
    await sleep(intervalMs);
  }
}
