import "dotenv/config";
import { Networks } from "@stellar/stellar-sdk";
import { runWatcherLoop } from "./lib.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const contractId = requireEnv("PAYTAG_CONTRACT_ID");
const tokenId = requireEnv("PAYTAG_TOKEN_ID");
const watcherSecret = requireEnv("WATCHER_SECRET");
const cursorFile = process.env.WATCHER_CURSOR_FILE ?? "watcher-state.json";
const startLedger = process.env.WATCHER_START_LEDGER
  ? Number(process.env.WATCHER_START_LEDGER)
  : undefined;
const pollIntervalMs = process.env.WATCHER_POLL_INTERVAL_MS
  ? Number(process.env.WATCHER_POLL_INTERVAL_MS)
  : 4000;

runWatcherLoop({
  rpcUrl,
  networkPassphrase,
  contractId,
  tokenId,
  watcherSecret,
  cursorFile,
  startLedger,
  pollIntervalMs,
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
