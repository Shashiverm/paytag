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
} from "@stellar/stellar-sdk";

const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";

async function fundWithFriendbot(publicKey: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Friendbot failed (${res.status}): ${body}`);
  }
}

async function main() {
  const contractId = process.env.CONTRACT_ID ?? process.argv[2];
  if (!contractId) {
    throw new Error("Usage: tsx scripts/step1_prove_w.ts <CONTRACT_ID>");
  }

  const server = new rpc.Server(RPC_URL);
  const payer = Keypair.random();
  console.log(`Funding ephemeral payer ${payer.publicKey()} via Friendbot...`);
  await fundWithFriendbot(payer.publicKey());

  const invoiceId = 42n;
  const wAddress = encodeMuxedContractAddress(contractId, invoiceId.toString());
  console.log(`Base contract ID : ${contractId}`);
  console.log(`Muxed W address  : ${wAddress} (id=${invoiceId})`);
  console.log(`Parsed Address.type: ${Address.fromString(wAddress).type}`);

  const xlmSacId = Asset.native().contractId(Networks.TESTNET);
  console.log(`XLM SAC ID       : ${xlmSacId}`);

  const xlmSac = new Contract(xlmSacId);
  const sourceAccount = await server.getAccount(payer.publicKey());
  const amountStroops = 10_000_000n; // 1 XLM

  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      xlmSac.call(
        "transfer",
        new Address(payer.publicKey()).toScVal(),
        Address.fromString(wAddress).toScVal(),
        nativeToScVal(amountStroops, { type: "i128" })
      )
    )
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(payer);

  console.log("Submitting XLM SAC transfer to W address...");
  const sendRes = await server.sendTransaction(prepared);
  if (sendRes.status !== "PENDING") {
    throw new Error(`sendTransaction failed: ${JSON.stringify(sendRes)}`);
  }

  const txHash = sendRes.hash;
  console.log(`Transaction hash : ${txHash}`);

  let getRes = await server.getTransaction(txHash);
  while (getRes.status === "NOT_FOUND") {
    await new Promise((r) => setTimeout(r, 1500));
    getRes = await server.getTransaction(txHash);
  }

  if (getRes.status !== "SUCCESS") {
    throw new Error(`Transaction failed (${getRes.status}): ${JSON.stringify(getRes)}`);
  }

  console.log(`Confirmed in ledger: ${getRes.ledger}`);

  const eventsRes = await server.getEvents({
    startLedger: getRes.ledger,
    endLedger: getRes.ledger + 1,
    filters: [
      {
        type: "contract",
        contractIds: [xlmSacId],
      },
    ],
  });

  console.log(`\nFound ${eventsRes.events.length} SAC event(s) in ledger ${getRes.ledger}:`);
  for (const ev of eventsRes.events) {
    if (ev.txHash !== txHash) continue;
    const topics = ev.topic.map((t) => scValToNative(t));
    const value = scValToNative(ev.value);
    console.log("Event ID :", ev.id);
    console.log("Topics   :", topics);
    console.log("Value    :", value);
  }
}

main().catch((err) => {
  console.error("Step 1 failed:", err);
  process.exit(1);
});
