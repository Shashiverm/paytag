import "dotenv/config";
import { execFileSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { pollOnce } from "../watcher/lib.js";

const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const NETWORK_PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const FRIENDBOT_URL = "https://friendbot.stellar.org";

async function fundWithFriendbot(publicKey: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Friendbot failed for ${publicKey} (${res.status}): ${body}`);
  }
}

async function submitTx(
  server: rpc.Server,
  signer: Keypair,
  op: xdr.Operation
): Promise<{ hash: string; ledger: number }> {
  const sourceAccount = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);

  const sendRes = await server.sendTransaction(prepared);
  if (sendRes.status !== "PENDING") {
    throw new Error(`sendTransaction failed: ${JSON.stringify(sendRes)}`);
  }

  let getRes = await server.getTransaction(sendRes.hash);
  while (getRes.status === "NOT_FOUND") {
    await new Promise((r) => setTimeout(r, 1500));
    getRes = await server.getTransaction(sendRes.hash);
  }
  if (getRes.status !== "SUCCESS") {
    throw new Error(`Transaction ${sendRes.hash} failed: ${getRes.status}`);
  }
  return { hash: sendRes.hash, ledger: getRes.ledger };
}

async function readInvoice(
  server: rpc.Server,
  caller: string,
  contract: Contract,
  id: bigint
): Promise<{ id: bigint; amount: bigint; paid: bigint; refunded: bigint; status: string }> {
  const sourceAccount = await server.getAccount(caller);
  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call("get_invoice", nativeToScVal(id, { type: "u64" })))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`Failed to read invoice ${id}`);
  }
  const raw = scValToNative(sim.result.retval) as {
    id: bigint;
    amount: bigint;
    paid: bigint;
    refunded: bigint;
    status: number | string | [string];
  };
  const statusMap: Record<string, string> = {
    "0": "Open",
    "1": "Underpaid",
    "2": "Paid",
    "3": "Overpaid",
  };
  const rawStatus = Array.isArray(raw.status) ? raw.status[0] : String(raw.status);
  const status = statusMap[rawStatus] ?? rawStatus;
  return {
    id: BigInt(raw.id),
    amount: BigInt(raw.amount),
    paid: BigInt(raw.paid),
    refunded: BigInt(raw.refunded),
    status,
  };
}

async function main() {
  const server = new rpc.Server(RPC_URL);
  const tokenId = process.env.PAYTAG_TOKEN_ID ?? Asset.native().contractId(NETWORK_PASSPHRASE);

  let admin: Keypair;
  let watcher: Keypair;
  let contractId = process.env.PAYTAG_CONTRACT_ID;

  if (contractId && process.env.ADMIN_SECRET && process.env.WATCHER_SECRET) {
    admin = Keypair.fromSecret(process.env.ADMIN_SECRET);
    watcher = Keypair.fromSecret(process.env.WATCHER_SECRET);
    console.log(`Using configured contract: ${contractId}`);
  } else {
    admin = Keypair.random();
    watcher = Keypair.random();
    console.log("Funding fresh testnet admin & watcher accounts via Friendbot...");
    await Promise.all([
      fundWithFriendbot(admin.publicKey()),
      fundWithFriendbot(watcher.publicKey()),
    ]);

    console.log("Deploying PayTag contract to Stellar Testnet...");
    const deployed = execFileSync(
      "stellar",
      [
        "contract",
        "deploy",
        "--wasm",
        "target/wasm32v1-none/release/paytag.wasm",
        "--source-account",
        admin.secret(),
        "--network",
        "testnet",
        "--",
        "--admin",
        admin.publicKey(),
        "--watcher",
        watcher.publicKey(),
        "--token",
        tokenId,
      ],
      { encoding: "utf8" }
    ).trim();
    contractId = deployed.split(/\r?\n/).pop()!.trim();
    console.log(`Deployed PayTag contract: ${contractId}`);
  }

  const payer = Keypair.random();
  console.log(`Funding ephemeral payer ${payer.publicKey()} via Friendbot...`);
  await fundWithFriendbot(payer.publicKey());

  const paytag = new Contract(contractId);
  const tokenSac = new Contract(tokenId);

  // Use unique IDs based on timestamp so repeated runs never collide
  const baseId = BigInt(Math.floor(Date.now() / 1000)) * 10n;
  const specs = [
    { id: baseId + 1n, label: "Full payment", expected: 10_000_000n, pay: 10_000_000n },
    { id: baseId + 2n, label: "Partial payment", expected: 10_000_000n, pay: 4_000_000n },
    { id: baseId + 3n, label: "Overpayment", expected: 10_000_000n, pay: 15_000_000n },
  ];

  console.log("\n1) Creating 3 invoices on-chain...");
  for (const s of specs) {
    const res = await submitTx(
      server,
      admin,
      paytag.call(
        "create_invoice",
        nativeToScVal(s.id, { type: "u64" }),
        nativeToScVal(s.expected, { type: "i128" })
      )
    );
    console.log(`  Created invoice #${s.id} (${s.label}) | tx=${res.hash}`);
  }

  const startLedger = (await server.getLatestLedger()).sequence;

  console.log("\n2) Paying invoices via their CAP-84 W addresses...");
  const paymentTxs = new Map<bigint, string>();
  for (const s of specs) {
    const wAddress = encodeMuxedContractAddress(contractId, s.id.toString());
    const res = await submitTx(
      server,
      payer,
      tokenSac.call(
        "transfer",
        new Address(payer.publicKey()).toScVal(),
        Address.fromString(wAddress).toScVal(),
        nativeToScVal(s.pay, { type: "i128" })
      )
    );
    paymentTxs.set(s.id, res.hash);
    console.log(`  Paid ${s.pay} stroops to ${wAddress} | tx=${res.hash}`);
  }

  console.log("\n3) Running watcher pollOnce (and verifying cursor deduplication)...");
  const cursorFile = "demo-cursor.json";
  try {
    unlinkSync(cursorFile);
  } catch {
    // ignore if missing
  }

  const poll1 = await pollOnce({
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    contractId,
    tokenId,
    watcherSecret: watcher.secret(),
    cursorFile,
    startLedger,
  });

  const poll2 = await pollOnce({
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    contractId,
    tokenId,
    watcherSecret: watcher.secret(),
    cursorFile,
  });
  console.log(
    `  Poll 1 recorded ${poll1.recorded.length} payment(s); Poll 2 (cursor resume) recorded ${poll2.recorded.length} payment(s).`
  );

  console.log("\n4) Final On-Chain Invoice Results:");
  const recordTxByInvoice = new Map<bigint, string>();
  for (const rec of poll1.recorded) {
    recordTxByInvoice.set(rec.invoiceId, rec.recordTxHash);
  }

  const webInvoices: Array<{
    id: string;
    wAddress: string;
    amount: string;
    paid: string;
    status: string;
    paymentTxHash: string;
    recordTxHash: string;
  }> = [];

  for (const s of specs) {
    const inv = await readInvoice(server, admin.publicKey(), paytag, s.id);
    const wAddress = encodeMuxedContractAddress(contractId, s.id.toString());
    const payTx = paymentTxs.get(s.id) ?? "";
    const recTx = recordTxByInvoice.get(s.id) ?? "";
    console.log(
      `  Invoice #${inv.id}: status=${inv.status} expected=${inv.amount} paid=${inv.paid} | W=${wAddress}`
    );
    console.log(`    paymentTx=${payTx}`);
    console.log(`    recordTx =${recTx}`);
    webInvoices.push({
      id: inv.id.toString(),
      wAddress,
      amount: inv.amount.toString(),
      paid: inv.paid.toString(),
      status: inv.status,
      paymentTxHash: payTx,
      recordTxHash: recTx,
    });
  }

  // Save public-only config & tx links for the static web UI (no secret keys!)
  mkdirSync("web", { recursive: true });
  writeFileSync(
    "web/config.json",
    JSON.stringify(
      {
        network: "testnet",
        rpcUrl: RPC_URL,
        networkPassphrase: NETWORK_PASSPHRASE,
        contractId,
        tokenId,
        txLinks: Object.fromEntries(
          webInvoices.map((i) => [
            i.id,
            { paymentTxHash: i.paymentTxHash, recordTxHash: i.recordTxHash },
          ])
        ),
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  console.log("\nSaved public contract config (no secrets) to web/config.json.");
}

main().catch((err) => {
  console.error("Demo failed:", err);
  process.exit(1);
});
