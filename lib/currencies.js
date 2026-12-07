// The currencies qstate swap offers inside Ledger Wallet.
//   id: the Ledger CAL id (https://crypto-assets-service.api.ledger.com), used as our currency id in every endpoint, so
//       Ledger Wallet, the Live App (Wallet API currency ids) and the provider API all speak the same identifiers.
//   chain / token: the same asset in the qstate swap rail's vocabulary (POST https://qstate.tensorust.com/api/swap/deposit).
//   blockchain / chainId / contract: the fields Ledger's /currencies schema asks for.
// Every route settles through a Relay deposit address, so the list is the intersection of Ledger Wallet's swap
// blockchains, Relay's chains and the rail. Contract addresses were checked against the CAL service on 2026-12-07.
// origin: false marks assets Relay accepts only as an output: its deposit addresses take "major tokens" only, and POL,
// AVAX and WBTC were refused as deposits on 2026-12-07. NO_ROUTE lists the pairs Relay has no route for.

const coin = (id, ticker, decimals, chain, blockchain, chainId, family) => ({
  id, ticker, decimals, chain, token: "native", type: "coin", blockchain, chainId, contract: null, family,
});
const erc20 = (id, ticker, decimals, chain, blockchain, chainId, contract) => ({
  id, ticker, decimals, chain, token: contract, type: "token", blockchain, chainId, contract, family: "ethereum",
});
const spl = (id, ticker, decimals, mint) => ({
  id, ticker, decimals, chain: "solana", token: mint, type: "token", blockchain: "solana", chainId: null, contract: mint, family: "solana",
});

export const CURRENCIES = [
  coin("bitcoin", "BTC", 8, "bitcoin", "bitcoin", null, "bitcoin"),

  coin("ethereum", "ETH", 18, "ethereum", "ethereum", 1, "ethereum"),
  erc20("ethereum/erc20/usd__coin", "USDC", 6, "ethereum", "ethereum", 1, "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
  erc20("ethereum/erc20/usd_tether__erc20_", "USDT", 6, "ethereum", "ethereum", 1, "0xdac17f958d2ee523a2206206994597c13d831ec7"),
  erc20("ethereum/erc20/dai_stablecoin_v2_0", "DAI", 18, "ethereum", "ethereum", 1, "0x6b175474e89094c44da98b954eedeac495271d0f"),
  { ...erc20("ethereum/erc20/wrapped_bitcoin", "WBTC", 8, "ethereum", "ethereum", 1, "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599"), origin: false },

  coin("base", "ETH", 18, "base", "base", 8453, "ethereum"),
  erc20("base/erc20/usd_coin", "USDC", 6, "base", "base", 8453, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),

  coin("arbitrum", "ETH", 18, "arbitrum", "arbitrum", 42161, "ethereum"),
  erc20("arbitrum/erc20/usd_coin", "USDC", 6, "arbitrum", "arbitrum", 42161, "0xaf88d065e77c8cc2239327c5edb3a432268e5831"),
  erc20("arbitrum/erc20/tether_usd", "USDT", 6, "arbitrum", "arbitrum", 42161, "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9"),

  coin("optimism", "ETH", 18, "optimism", "optimism", 10, "ethereum"),
  erc20("optimism/erc20/usd_coin", "USDC", 6, "optimism", "optimism", 10, "0x0b2c639c533813f4aa9d7837caf62653d097ff85"),

  { ...coin("polygon", "POL", 18, "polygon", "polygon", 137, "ethereum"), origin: false },
  erc20("polygon/erc20/usd_coin", "USDC", 6, "polygon", "polygon", 137, "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359"),
  erc20("polygon/erc20/(pos)_tether_usd", "USDT", 6, "polygon", "polygon", 137, "0xc2132d05d31c914a87c6611c10748aeb04b58e8f"),

  coin("bsc", "BNB", 18, "bsc", "bsc", 56, "ethereum"),
  erc20("bsc/bep20/binance-peg_usd_coin", "USDC", 18, "bsc", "bsc", 56, "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d"),
  erc20("bsc/bep20/binance-peg_bsc-usd", "USDT", 18, "bsc", "bsc", 56, "0x55d398326f99059ff775485246999027b3197955"),

  { ...coin("avalanche_c_chain", "AVAX", 18, "avalanche", "avalanche_c_chain", 43114, "ethereum"), origin: false },
  coin("linea", "ETH", 18, "linea", "linea", 59144, "ethereum"),

  coin("solana", "SOL", 9, "solana", "solana", null, "solana"),
  spl("solana/spl/epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v", "USDC", 6, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  spl("solana/spl/es9vmfrzacermjfrf4h2fyd4kconky11mcce8benwnyb", "USDT", 6, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
];

// Assets the exchange-provider API (/api/exchange/v1) offers on top of the Ledger list. Kept out of CURRENCIES so the
// Ledger provider API, the Live App and its manifest keep the list Ledger reviewed. Relay quoted TRX and TRC-20 USDT
// both as deposits and as outputs on 2026-12-07.
const trc20 = (id, ticker, decimals, contract) => ({
  id, ticker, decimals, chain: "tron", token: contract, type: "token", blockchain: "tron", chainId: null, contract, family: "tron",
});
export const EXCHANGE_EXTRA = [
  coin("tron", "TRX", 6, "tron", "tron", null, "tron"),
  trc20("tron/trc20/tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t", "USDT", 6, "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"),
];
export const EXCHANGE_CURRENCIES = [...CURRENCIES, ...EXCHANGE_EXTRA];

export const NO_ROUTE = new Set(["solana>bitcoin"]);

/** Whether a from -> to swap can be offered (deposit-address origin, a Relay route, two different assets). */
export function routable(from, to) {
  return from.id !== to.id && from.origin !== false && !NO_ROUTE.has(`${from.id}>${to.id}`);
}

const BY_ID = new Map(CURRENCIES.map((c) => [c.id, c]));

export function currency(id) {
  if (id == null) return null;
  return BY_ID.get(String(id).trim().toLowerCase()) ?? BY_ID.get(String(id).trim()) ?? null;
}

/** Ledger's /currencies item for a currency (blockchain OR chainId; contract for tokens). */
export function ledgerItem(c) {
  return {
    id: c.id,
    type: c.type,
    blockchain: c.blockchain,
    ...(c.chainId ? { chainId: c.chainId } : {}),
    ...(c.contract ? { contract: c.contract } : {}),
  };
}

/** Address kind of a currency's chain, for placeholders and validation. */
export function kindOf(c) {
  if (c.chain === "bitcoin") return "bitcoin";
  if (c.chain === "solana") return "solana";
  if (c.chain === "tron") return "tron";
  return "evm";
}
