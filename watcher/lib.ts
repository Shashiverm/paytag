import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

export interface WatcherConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  tokenId: string;
  watcherSecret: string;
  cursorFile: string;
  startLedger?: number;
  pollIntervalMs?: number;
}

export interface RecordedPaymentResult {
  invoiceId: bigint;
  amount: bigint;
  eventId: string;
  paymentTxHash: string;
  recordTxHash: string;
}

export interface UnknownInvoiceLog {
  invoiceId: bigint;
  amount: bigint;
  eventId: string;
  paymentTxHash: string;
}

export interface PollResult {
  cursor?: string;
  recorded: RecordedPaymentResult[];
  unknownInvoices: UnknownInvoiceLog[];
  skippedDuplicates: string[];
}

interface CursorState {
  cursor?: string;
  lastLedger?: number;
}

function loadCursorState(cursorFile: string): CursorState {
  if (!existsSync(cursorFile)) return {};
  try {
    return JSON.parse(readFileSync(cursorFile, "utf8")) as CursorState;
  } catch {
    return {};
  }
}

function saveCursorState(cursorFile: string, state: CursorState): void {
  writeFileSync(cursorFile, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function parseTransferEventValue(rawValue: xdr.ScVal): { amount: bigint; toMuxedId?: bigint } | null {
  const native = scValToNative(rawValue) as unknown;
  if (!native || typeof native !== "object" || Array.isArray(native)) {
    return null;
  }
  const map = native as Record<string, unknown>;
  if (map.to_muxed_id === undefined || map.amount === undefined) {
    return null;
  }
  const amount = BigInt(map.amount as string | number | bigint);
  const toMuxedId = BigInt(map.to_muxed_id as string | number | bigint);
  return { amount, toMuxedId };
}

async function submitContractCall(
  server: rpc.Server,
  networkPassphrase: string,
  signer: Keypair,
  operation: xdr.Operation
): Promise<string> {
  const sourceAccount = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase,
  })
    .addOperation(operation)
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
    throw new Error(`Transaction ${sendRes.hash} failed with status ${getRes.status}`);
  }
  return sendRes.hash;
}

async function invoiceExists(
  server: rpc.Server,
  networkPassphrase: string,
  callerPublicKey: string,
  paytagContract: Contract,
  invoiceId: bigint
): Promise<boolean> {
  const sourceAccount = await server.getAccount(callerPublicKey);
  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase,
  })
    .addOperation(paytagContract.call("get_invoice", nativeToScVal(invoiceId, { type: "u64" })))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  return rpc.Api.isSimulationSuccess(sim);
}

async function isEventProcessed(
  server: rpc.Server,
  networkPassphrase: string,
  callerPublicKey: string,
  paytagContract: Contract,
  eventId: string
): Promise<boolean> {
  const sourceAccount = await server.getAccount(callerPublicKey);
  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase,
  })
    .addOperation(
      paytagContract.call("is_event_processed", nativeToScVal(eventId, { type: "string" }))
    )
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    return false;
  }
  return Boolean(scValToNative(sim.result.retval));
}

export async function pollOnce(config: WatcherConfig): Promise<PollResult> {
  const server = new rpc.Server(config.rpcUrl);
  const watcherKeypair = Keypair.fromSecret(config.watcherSecret);
  const paytagContract = new Contract(config.contractId);

  const state = loadCursorState(config.cursorFile);
  let startLedger = config.startLedger;
  if (!state.cursor && !startLedger) {
    const latest = await server.getLatestLedger();
    startLedger = Math.max(1, latest.sequence - 20);
  }

  const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  const destTopic = new Address(config.contractId).toScVal().toXDR("base64");
  const filters: rpc.Api.EventFilter[] = [
    {
      type: "contract",
      contractIds: [config.tokenId],
      topics: [[transferTopic, "*", destTopic, "**"]],
    },
  ];

  const recorded: RecordedPaymentResult[] = [];
  const unknownInvoices: UnknownInvoiceLog[] = [];
  const skippedDuplicates: string[] = [];

  let cursor = state.cursor;
  let latestLedger = state.lastLedger;
  const limit = 100;

  for (;;) {
    const req: rpc.Api.GetEventsRequest = cursor
      ? { cursor, limit, filters }
      : { startLedger: startLedger!, limit, filters };

    const eventsRes = await server.getEvents(req);
    latestLedger = eventsRes.latestLedger;

    for (const ev of eventsRes.events) {
      const topics = ev.topic.map((t) => scValToNative(t) as unknown);
      if (topics[0] !== "transfer") continue;
      if (topics[2] !== config.contractId) continue;

      const parsed = parseTransferEventValue(ev.value);
      if (!parsed || parsed.toMuxedId === undefined) continue;

      const { amount, toMuxedId: invoiceId } = parsed;
      if (amount <= 0n) continue;

      const already = await isEventProcessed(
        server,
        config.networkPassphrase,
        watcherKeypair.publicKey(),
        paytagContract,
        ev.id
      );
      if (already) {
        skippedDuplicates.push(ev.id);
        continue;
      }

      const exists = await invoiceExists(
        server,
        config.networkPassphrase,
        watcherKeypair.publicKey(),
        paytagContract,
        invoiceId
      );
      if (!exists) {
        console.warn(
          `[UNKNOWN INVOICE] invoiceId=${invoiceId} amount=${amount} eventId=${ev.id} tx=${ev.txHash} — flagged for manual review`
        );
        unknownInvoices.push({
          invoiceId,
          amount,
          eventId: ev.id,
          paymentTxHash: ev.txHash,
        });
        continue;
      }

      const recordTxHash = await submitContractCall(
        server,
        config.networkPassphrase,
        watcherKeypair,
        paytagContract.call(
          "record_payment",
          nativeToScVal(invoiceId, { type: "u64" }),
          nativeToScVal(amount, { type: "i128" }),
          nativeToScVal(ev.id, { type: "string" })
        )
      );

      console.log(
        `[RECORDED] invoiceId=${invoiceId} amount=${amount} eventId=${ev.id} paymentTx=${ev.txHash} recordTx=${recordTxHash}`
      );
      recorded.push({
        invoiceId,
        amount,
        eventId: ev.id,
        paymentTxHash: ev.txHash,
        recordTxHash,
      });
    }

    if (eventsRes.cursor) {
      cursor = eventsRes.cursor;
    }
    if (eventsRes.events.length < limit) {
      break;
    }
  }

  if (cursor) {
    saveCursorState(config.cursorFile, {
      cursor,
      lastLedger: latestLedger,
    });
  }

  return {
    cursor,
    recorded,
    unknownInvoices,
    skippedDuplicates,
  };
}

export async function runWatcherLoop(config: WatcherConfig): Promise<void> {
  const intervalMs = config.pollIntervalMs ?? 4000;
  console.log(
    `PayTag watcher started.\n  Contract : ${config.contractId}\n  Token    : ${config.tokenId}\n  Cursor   : ${config.cursorFile}`
  );

  // Validate contract address format early
  Address.fromString(config.contractId);

  for (;;) {
    try {
      await pollOnce(config);
    } catch (err) {
      console.error("Watcher poll error:", err);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
