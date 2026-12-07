// The Live App flow against Ledger's Wallet API simulator (@ledgerhq/wallet-api-simulator): the same client calls the app
// makes inside Ledger Wallet, answered by the simulator's wallet server instead of the real app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WalletAPIClient } from "@ledgerhq/wallet-api-client";
import { getSimulatorTransport, profiles } from "@ledgerhq/wallet-api-simulator";
import { deserializeAccount } from "@ledgerhq/wallet-api-core";
import { execute, loadAccounts, waitForStatus } from "../liveapp/flow.js";

const DEP_EVM = "0x1e3C42114FC79D2E1Cb7E78334e9Eb47Cd5922C1";
const DEP_BTC = "bc1qxx7m2l4yqrs3mzv5ydmfr6q2tgfq3wrw7y0qkd";
const DEP_SOL = "2UTTfjCk2rro5p11gVkN5BWsDt6p9V1e8hkVZXXNxgsp";

const acct = (id, name, currency, address, balance, parentAccountId) => ({ id, name, currency, address, balance, spendableBalance: balance, blockHeight: 1, lastSyncDate: "2026-12-07T00:00:00", ...(parentAccountId ? { parentAccountId } : {}) });
const ACCOUNTS = [
  acct("btc-1", "Bitcoin 1", "bitcoin", "bc1qnaxajr8t42370mamx257kuxfq4z8w4j9hwqqnl", "50000000"),
  acct("eth-1", "Ethereum 1", "ethereum", "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D", "2000000000000000000"),
  acct("eth-1-usdc", "USDC", "ethereum/erc20/usd__coin", "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D", "500000000", "eth-1"),
  acct("sol-1", "Solana 1", "solana", "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw8CLSKcqQjEF", "9000000000"),
  acct("sol-1-usdc", "USDC (Solana)", "solana/spl/epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v", "52RE8JRB3YmJYEUX7Xuuf5oCPTB9Jx1gw8CLSKcqQjEF", "100000000", "sol-1"),
  acct("doge-1", "Dogecoin 1", "dogecoin", "D8...", "1"),
];

function setup() {
  const signed = [];
  const profile = {
    ...profiles.STANDARD,
    accounts: ACCOUNTS.map(deserializeAccount),
    methods: (ctx) => ({
      ...profiles.STANDARD.methods(ctx),
      "transaction.signAndBroadcast": (params) => { signed.push(params); return `0xsigned${signed.length}`; },
    }),
  };
  const client = new WalletAPIClient(getSimulatorTransport(profile));
  return { client, signed };
}

function fakeApi(depositAddress, sendBase) {
  const orders = [];
  return {
    orders,
    quote: async () => ({ amountTo: "1" }),
    order: async (o) => { orders.push(o); return { swapId: "0xreq_abc123", depositAddress, sendBase, send: o.amount, receive: "1", fee: { bps: 85 } }; },
    status: async () => ({ status: "FINISHED", amount: "1" }),
  };
}

test("simulator: lists only the Ledger accounts qstate swap supports", async () => {
  const { client } = setup();
  const accounts = await loadAccounts(client);
  assert.deepEqual(accounts.map((a) => a.id).sort(), ["btc-1", "eth-1", "eth-1-usdc", "sol-1", "sol-1-usdc"]);
});

test("simulator: ETH -> BTC signs a plain ETH transfer of the exact amount to the deposit address", async () => {
  const { client, signed } = setup();
  const accounts = await loadAccounts(client);
  const api = fakeApi(DEP_EVM, "250000000000000000");
  const { order, txHash } = await execute(client, api, { fromAccount: accounts.find((a) => a.id === "eth-1"), toAccount: accounts.find((a) => a.id === "btc-1"), amount: "0.25" });
  assert.equal(txHash, "0xsigned1");
  assert.equal(order.depositAddress, DEP_EVM);
  assert.deepEqual(api.orders[0], { from: "ethereum", to: "bitcoin", amount: "0.25", refundAddress: "0xDad77910DbDFdE764fC21FCD4E74D71bBACA6D8D", payoutAddress: "bc1qnaxajr8t42370mamx257kuxfq4z8w4j9hwqqnl" });
  const p = signed[0];
  assert.equal(p.accountId, "eth-1");
  assert.equal(p.transaction.family, "ethereum");
  assert.equal(p.transaction.recipient, DEP_EVM);
  assert.equal(p.transaction.amount.toString(10), "250000000000000000");
  assert.equal(p.transaction.data, undefined); // no contract call: nothing to blind-sign
});

test("simulator: BTC -> USDC signs a bitcoin transfer", async () => {
  const { client, signed } = setup();
  const accounts = await loadAccounts(client);
  await execute(client, fakeApi(DEP_BTC, "1000000"), { fromAccount: accounts.find((a) => a.id === "btc-1"), toAccount: accounts.find((a) => a.id === "eth-1-usdc"), amount: "0.01" });
  assert.equal(signed[0].transaction.family, "bitcoin");
  assert.equal(signed[0].transaction.recipient, DEP_BTC);
  assert.equal(signed[0].transaction.amount.toString(10), "1000000");
});

test("simulator: Solana USDC -> SOL uses the SPL token transfer model on the token account", async () => {
  const { client, signed } = setup();
  const accounts = await loadAccounts(client);
  await execute(client, fakeApi(DEP_SOL, "25000000"), { fromAccount: accounts.find((a) => a.id === "sol-1-usdc"), toAccount: accounts.find((a) => a.id === "sol-1"), amount: "25" });
  const t = signed[0].transaction;
  assert.equal(signed[0].accountId, "sol-1-usdc");
  assert.equal(t.family, "solana");
  assert.equal(t.model.kind, "token.transfer");
  assert.equal(t.model.uiState.subAccountId, "sol-1-usdc");
  assert.equal(t.amount.toString(10), "25000000");
});

test("simulator: refuses an order whose amount differs from what the user typed", async () => {
  const { client, signed } = setup();
  const accounts = await loadAccounts(client);
  await assert.rejects(execute(client, fakeApi(DEP_EVM, "999"), { fromAccount: accounts.find((a) => a.id === "eth-1"), toAccount: accounts.find((a) => a.id === "btc-1"), amount: "0.25" }), /does not match/);
  assert.equal(signed.length, 0);
});

test("simulator: refuses amounts above the spendable balance before creating an order", async () => {
  const { client } = setup();
  const accounts = await loadAccounts(client);
  const api = fakeApi(DEP_EVM, "1");
  await assert.rejects(execute(client, api, { fromAccount: accounts.find((a) => a.id === "eth-1"), toAccount: accounts.find((a) => a.id === "btc-1"), amount: "3" }), /not enough/);
  assert.equal(api.orders.length, 0);
});

test("status polling stops on a final state", async () => {
  const seen = [];
  const api = { status: async () => (seen.length < 2 ? { status: "PENDING" } : { status: "FINISHED", amount: "1" }) };
  const s = await waitForStatus(api, "x", { onUpdate: (u) => seen.push(u.status), sleep: async () => {} });
  assert.equal(s.status, "FINISHED");
  assert.deepEqual(seen, ["PENDING", "PENDING", "FINISHED"]);
});
