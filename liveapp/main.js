// qstate swap Live App UI (runs inside Ledger Wallet's Discover section through the Wallet API).
// start() takes the transport factory: Ledger Wallet's window messages in production (entry.js), the Wallet API simulator
// in liveapp/dev-sim.js.
import { WalletAPIClient } from "@ledgerhq/wallet-api-client";
import BigNumber from "bignumber.js";
import { currency } from "../lib/currencies.js";
import { fromBase } from "../lib/units.js";
import { execute, loadAccounts, makeApi, waitForStatus } from "./flow.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
if (params.get("theme") === "light") document.documentElement.dataset.theme = "light";

let api = makeApi("");
let client, accounts = [], lastQuote = null, quoteTimer = null, busy = false;

function label(a) {
  const c = currency(a.currency);
  const bal = c ? short(fromBase(BigInt(new BigNumber(a.spendableBalance ?? a.balance ?? 0).integerValue().toFixed()), c.decimals)) : "";
  const chain = c && c.type === "token" ? ` on ${c.blockchain.replace("_c_chain", "")}` : "";
  return `${a.name} · ${c ? c.ticker : a.currency}${chain} · ${bal}`;
}

/** Display only: up to 8 decimals, trailing zeros dropped (amounts sent and signed are never rounded). */
function short(x) {
  const [i, f = ""] = String(x).split(".");
  const t = f.slice(0, 8).replace(/0+$/, "");
  return t ? `${i}.${t}` : i;
}

function setStatus(text, kind = "") { const s = $("status"); s.textContent = text; s.className = `status ${kind}`; }

function fill(select, list, keep) {
  select.innerHTML = "";
  for (const a of list) { const o = document.createElement("option"); o.value = a.id; o.textContent = label(a); select.appendChild(o); }
  if (keep && list.some((a) => a.id === keep)) select.value = keep;
}

const acc = (id) => accounts.find((a) => a.id === id);

function render() {
  const from = acc($("from").value), to = acc($("to").value);
  const ok = from && to && from.id !== to.id && from.currency !== to.currency && Number($("amount").value) > 0;
  $("swap").disabled = !ok || !lastQuote || busy;
}

async function refreshQuote() {
  lastQuote = null; render();
  const from = acc($("from").value), to = acc($("to").value), amount = $("amount").value.trim();
  $("quote").hidden = true;
  if (!from || !to || !amount || !(Number(amount) > 0)) return;
  if (from.currency === to.currency) { setStatus("Pick two different assets.", "warn"); return; }
  setStatus("Getting a quote...");
  try {
    const q = await api.quote(from.currency, to.currency, amount);
    const tc = currency(to.currency), fc = currency(from.currency);
    lastQuote = q;
    $("q-send").textContent = `${amount} ${fc.ticker}`;
    $("q-receive").textContent = `about ${short(q.amountTo)} ${tc.ticker}`;
    $("q-fee").textContent = `${short(q.providerFees)} ${tc.ticker} (0.85%, included)`;
    $("q-net").textContent = `${short(q.payoutNetworkFees)} ${tc.ticker}`;
    $("quote").hidden = false;
    setStatus("Rate floats until your deposit arrives (max slippage 3%).");
  } catch (e) {
    const min = e.additionalFields?.minRequiredAmount;
    setStatus(min ? `Minimum for this route: ${min} ${currency(from.currency).ticker}.` : `No quote: ${e.message}`, "warn");
  }
  render();
}

function scheduleQuote() { clearTimeout(quoteTimer); quoteTimer = setTimeout(refreshQuote, 450); }

async function swap() {
  const fromAccount = acc($("from").value), toAccount = acc($("to").value), amount = $("amount").value.trim();
  busy = true; render();
  try {
    setStatus("Creating your deposit address...");
    const { order, txHash } = await execute(client, api, { fromAccount, toAccount, amount });
    setStatus(`Sent. Transaction ${txHash.slice(0, 18)}... Waiting for the swap to fill.`, "ok");
    $("swapid").textContent = `Swap ID ${order.swapId}`;
    const final = await waitForStatus(api, order.swapId, { onUpdate: (s) => { if (s.status === "PENDING") setStatus(`In progress (${s.payinTransactionId ? "deposit seen" : "waiting for your deposit"}).`, "ok"); } });
    const tc = currency(toAccount.currency);
    if (final.status === "FINISHED") setStatus(`Done: ${short(final.amount)} ${tc.ticker} delivered to ${toAccount.name}.`, "ok");
    else if (final.status === "REFUNDED") setStatus("The swap could not fill and your deposit was refunded.", "warn");
    else setStatus(`Status: ${final.status}. Contact support with your Swap ID.`, "warn");
  } catch (e) {
    setStatus(e?.message?.includes("denied") || e?.message?.includes("Rejected") ? "Cancelled on your Ledger." : `Swap failed: ${e.message}`, "warn");
  } finally { busy = false; render(); }
}

export async function start(makeTransport, apiBase = "") {
  api = makeApi(apiBase);
  try {
    const transport = makeTransport();
    client = new WalletAPIClient(transport);
    accounts = await loadAccounts(client);
  } catch (e) {
    setStatus(`Open this app from Ledger Wallet (Discover). ${e.message ?? ""}`, "warn");
    return;
  }
  if (accounts.length < 2) { setStatus("Add at least two accounts in Ledger Wallet (for example Bitcoin and Ethereum) to swap between them.", "warn"); }
  const origins = accounts.filter((a) => currency(a.currency)?.origin !== false); // Relay deposit addresses take major tokens only
  fill($("from"), origins);
  fill($("to"), accounts, accounts.find((a) => a.currency !== origins[0]?.currency)?.id);
  for (const id of ["from", "to"]) $(id).addEventListener("change", scheduleQuote);
  $("amount").addEventListener("input", scheduleQuote);
  $("flip").addEventListener("click", () => {
    const f = $("from").value, t = $("to").value;
    if (!origins.some((a) => a.id === t)) { setStatus("That asset can be received but not sent through a deposit address.", "warn"); return; }
    $("from").value = t; $("to").value = f; scheduleQuote();
  });
  $("swap").addEventListener("click", swap);
  if (accounts.length >= 2) setStatus("Pick what to send, the amount, and the account that receives.");
  render();
}
