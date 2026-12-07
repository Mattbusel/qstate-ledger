// Runs the real POST /swap/float handler (lib/provider.js) with the rail call stubbed, and prints the JSON response.
// The Speculos test (speculos/test_swap_ng.py) feeds that payload and signature to Ledger's Exchange app.
//   node scripts/make-payload.mjs '{"amount":"0.1","currencyFrom":"ethereum",...,"nonce":"<hex>"}' <payinAddress> <buyAmountBase>
// The signing key comes from LEDGER_SWAP_TEST_PRIVATE_KEY (the test environment key path of the handler).
const [, , bodyJson, payin, buyBase] = process.argv;
if (!bodyJson || !payin || !buyBase) {
  console.error("usage: node scripts/make-payload.mjs '<swap/float JSON body>' <payinAddress> <buyAmountBase>");
  process.exit(2);
}
const { swapFloat, publicKeys } = await import("../lib/provider.js");
const fetchImpl = async () => ({ ok: true, status: 201, json: async () => ({ deposit: { address: payin }, request_id: "0x" + "00".repeat(32), buy: { amount: buyBase } }) });
const r = await swapFloat(JSON.parse(bodyJson), "test", { fetchImpl });
console.log(JSON.stringify({ ...r.body, publicKey: publicKeys().test.publicKey }));
