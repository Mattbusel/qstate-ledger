// Production entry: talk to Ledger Wallet through window messages.
import { WindowMessageTransport } from "@ledgerhq/wallet-api-client";
import { start } from "./main.js";

start(() => {
  const t = new WindowMessageTransport();
  t.connect();
  return t;
});
