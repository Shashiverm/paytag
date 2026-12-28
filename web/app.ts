import {
  Account,
  Contract,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";

const DUMMY_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const STATUS_MAP: Record<string, string> = {
  "0": "Open",
  "1": "Underpaid",
  "2": "Paid",
  "3": "Overpaid",
};

interface WebConfig {
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  txLinks?: Record<string, { paymentTxHash?: string; recordTxHash?: string }>;
}

function formatXlm(stroops: bigint | number | string): string {
  const n = Number(stroops) / 1e7;
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 7 })} XLM (${stroops} stroops)`;
}

async function simulateRead(
  server: rpc.Server,
  networkPassphrase: string,
  op: ReturnType<Contract["call"]>
): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, "0"), {
    fee: "100",
    networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error("RPC simulation failed");
  }
  return scValToNative(sim.result.retval);
}

async function loadInvoices(): Promise<void> {
  const listEl = document.getElementById("invoice-list")!;
  const contractLink = document.getElementById("contract-link") as HTMLAnchorElement;
  const updatedEl = document.getElementById("last-updated")!;

  try {
    const cfgRes = await fetch("./config.json", { cache: "no-store" });
    if (!cfgRes.ok) throw new Error("Failed to load config.json");
    const cfg = (await cfgRes.json()) as WebConfig;

    contractLink.textContent = cfg.contractId;
    contractLink.href = `https://stellar.expert/explorer/testnet/contract/${cfg.contractId}`;

    const server = new rpc.Server(cfg.rpcUrl);
    const contract = new Contract(cfg.contractId);

    const ids = (await simulateRead(
      server,
      cfg.networkPassphrase,
      contract.call("list_invoice_ids")
    )) as Array<bigint | number | string>;

    if (!Array.isArray(ids) || ids.length === 0) {
      listEl.innerHTML = `<div class="empty">No invoices found on this contract yet.</div>`;
      return;
    }

    const invoices = await Promise.all(
      ids.map(
        (id) =>
          simulateRead(
            server,
            cfg.networkPassphrase,
            contract.call("get_invoice", nativeToScVal(BigInt(id), { type: "u64" }))
          ) as Promise<{
            id: bigint;
            amount: bigint;
            paid: bigint;
            status: number | string | [string];
          }>
      )
    );

    listEl.innerHTML = "";
    for (const inv of invoices) {
      const idStr = String(inv.id);
      const rawStatus = Array.isArray(inv.status) ? String(inv.status[0]) : String(inv.status);
      const status = STATUS_MAP[rawStatus] ?? rawStatus;
      const wAddress = encodeMuxedContractAddress(cfg.contractId, idStr);
      const links = cfg.txLinks?.[idStr] ?? {};

      const card = document.createElement("article");
      card.className = "card";
      card.innerHTML = `
        <div class="card-top">
          <span class="inv-id">Invoice #${idStr}</span>
          <span class="status status-${status}">${status}</span>
        </div>
        <div class="row">
          <span><span class="label">Expected:</span> ${formatXlm(inv.amount)}</span>
          <span><span class="label">Paid:</span> ${formatXlm(inv.paid)}</span>
        </div>
        <div class="w-box">
          <span class="mono">${wAddress}</span>
          <button class="secondary copy-btn" type="button" data-copy="${wAddress}">Copy W</button>
        </div>
        <div class="links">
          ${
            links.paymentTxHash
              ? `<a href="https://stellar.expert/explorer/testnet/tx/${links.paymentTxHash}" target="_blank" rel="noopener noreferrer">Payment Tx (${links.paymentTxHash.slice(0, 8)}…)</a>`
              : `<span class="label">No recorded payment tx link</span>`
          }
          ${
            links.recordTxHash
              ? `<a href="https://stellar.expert/explorer/testnet/tx/${links.recordTxHash}" target="_blank" rel="noopener noreferrer">Watcher Record Tx (${links.recordTxHash.slice(0, 8)}…)</a>`
              : ""
          }
        </div>
      `;
      listEl.appendChild(card);
    }

    document.querySelectorAll(".copy-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const val = btn.getAttribute("data-copy");
        if (val && navigator.clipboard) {
          await navigator.clipboard.writeText(val);
          btn.textContent = "Copied!";
          setTimeout(() => {
            btn.textContent = "Copy W";
          }, 1200);
        }
      });
    });

    updatedEl.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    listEl.innerHTML = `<div class="error">Error loading invoices: ${message}</div>`;
  }
}

document.getElementById("refresh-btn")?.addEventListener("click", loadInvoices);
void loadInvoices();
