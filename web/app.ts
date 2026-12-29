import {
  Account,
  Contract,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import QRCode from "qrcode";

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

interface InvoiceView {
  id: string;
  amount: bigint;
  paid: bigint;
  status: string;
  wAddress: string;
  paymentTxHash?: string;
  recordTxHash?: string;
}

let activeConfig: WebConfig | null = null;
let allInvoices: InvoiceView[] = [];
let activeFilter = "All";
let searchQuery = "";

function formatXlm(stroops: bigint): string {
  const n = Number(stroops) / 1e7;
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 7 })} XLM`;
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

async function openQrModal(title: string, wAddress: string): Promise<void> {
  const modal = document.getElementById("qr-modal")!;
  const titleEl = document.getElementById("qr-title")!;
  const imgEl = document.getElementById("qr-img") as HTMLImageElement;
  const addrEl = document.getElementById("qr-addr")!;

  titleEl.textContent = title;
  addrEl.textContent = wAddress;
  imgEl.src = await QRCode.toDataURL(wAddress, { width: 240, margin: 1 });
  modal.classList.add("open");
}

function updatePreview(): void {
  const input = document.getElementById("preview-id") as HTMLInputElement | null;
  const out = document.getElementById("preview-w");
  if (!input || !out || !activeConfig) return;

  const raw = input.value.trim();
  if (!/^\d+$/.test(raw)) {
    out.textContent = "Enter a non-negative integer invoice ID.";
    return;
  }
  try {
    out.textContent = encodeMuxedContractAddress(activeConfig.contractId, raw);
  } catch (err) {
    out.textContent = err instanceof Error ? err.message : "Invalid ID";
  }
}

function renderInvoices(): void {
  const listEl = document.getElementById("invoice-list")!;
  const q = searchQuery.trim().toLowerCase();

  const filtered = allInvoices.filter((inv) => {
    if (activeFilter !== "All" && inv.status !== activeFilter) return false;
    if (q && !inv.id.includes(q) && !inv.wAddress.toLowerCase().includes(q)) return false;
    return true;
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty">No matching invoices.</div>`;
    return;
  }

  listEl.innerHTML = "";
  for (const inv of filtered) {
    const pct =
      inv.amount > 0n
        ? Math.min(100, Number((inv.paid * 100n) / inv.amount))
        : 0;

    const card = document.createElement("article");
    card.className = "card";
    card.innerHTML = `
      <div class="card-top">
        <span class="inv-id">Invoice #${inv.id}</span>
        <span class="status status-${inv.status}">${inv.status}</span>
      </div>
      <div class="row">
        <span><span class="label">Expected:</span> ${formatXlm(inv.amount)} (${inv.amount} stroops)</span>
        <span><span class="label">Paid:</span> ${formatXlm(inv.paid)} (${inv.paid} stroops)</span>
      </div>
      <div class="progress-track" aria-hidden="true">
        <div class="progress-fill ${inv.status}" style="width: ${pct}%"></div>
      </div>
      <div class="w-box">
        <span class="mono">${inv.wAddress}</span>
        <div class="w-actions">
          <button class="secondary copy-btn" type="button" data-copy="${inv.wAddress}">Copy W</button>
          <button class="secondary qr-btn" type="button" data-id="${inv.id}" data-w="${inv.wAddress}">QR</button>
        </div>
      </div>
      <div class="links">
        ${
          inv.paymentTxHash
            ? `<a href="https://stellar.expert/explorer/testnet/tx/${inv.paymentTxHash}" target="_blank" rel="noopener noreferrer">Payment Tx (${inv.paymentTxHash.slice(0, 8)}…)</a>`
            : `<span class="label">No recorded payment tx link</span>`
        }
        ${
          inv.recordTxHash
            ? `<a href="https://stellar.expert/explorer/testnet/tx/${inv.recordTxHash}" target="_blank" rel="noopener noreferrer">Watcher Record Tx (${inv.recordTxHash.slice(0, 8)}…)</a>`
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

  document.querySelectorAll(".qr-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-id") ?? "";
      const w = btn.getAttribute("data-w") ?? "";
      if (w) void openQrModal(`Invoice #${id}`, w);
    });
  });
}

async function loadInvoices(): Promise<void> {
  const listEl = document.getElementById("invoice-list")!;
  const contractLink = document.getElementById("contract-link") as HTMLAnchorElement;
  const updatedEl = document.getElementById("last-updated")!;

  try {
    const cfgRes = await fetch("./config.json", { cache: "no-store" });
    if (!cfgRes.ok) throw new Error("Failed to load config.json");
    const cfg = (await cfgRes.json()) as WebConfig;
    activeConfig = cfg;
    updatePreview();

    contractLink.textContent = cfg.contractId;
    contractLink.href = `https://stellar.expert/explorer/testnet/contract/${cfg.contractId}`;

    const server = new rpc.Server(cfg.rpcUrl);
    const contract = new Contract(cfg.contractId);

    const [idsRaw, withdrawableRaw] = await Promise.all([
      simulateRead(server, cfg.networkPassphrase, contract.call("list_invoice_ids")),
      simulateRead(server, cfg.networkPassphrase, contract.call("get_withdrawable")),
    ]);

    const ids = (idsRaw as Array<bigint | number | string>) ?? [];
    const withdrawable = BigInt(withdrawableRaw as string | number | bigint);

    const rawInvoices = await Promise.all(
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

    allInvoices = rawInvoices.map((inv) => {
      const idStr = String(inv.id);
      const rawStatus = Array.isArray(inv.status) ? String(inv.status[0]) : String(inv.status);
      const status = STATUS_MAP[rawStatus] ?? rawStatus;
      const links = cfg.txLinks?.[idStr] ?? {};
      return {
        id: idStr,
        amount: BigInt(inv.amount),
        paid: BigInt(inv.paid),
        status,
        wAddress: encodeMuxedContractAddress(cfg.contractId, idStr),
        paymentTxHash: links.paymentTxHash,
        recordTxHash: links.recordTxHash,
      };
    });

    const totalCollected = allInvoices.reduce((acc, i) => acc + i.paid, 0n);
    const counts = allInvoices.reduce<Record<string, number>>((acc, i) => {
      acc[i.status] = (acc[i.status] ?? 0) + 1;
      return acc;
    }, {});

    document.getElementById("stat-total")!.textContent = String(allInvoices.length);
    document.getElementById("stat-breakdown")!.textContent =
      `${counts.Paid ?? 0} Paid · ${counts.Underpaid ?? 0} Underpaid · ${counts.Overpaid ?? 0} Overpaid`;
    document.getElementById("stat-collected")!.textContent = formatXlm(totalCollected);
    document.getElementById("stat-withdrawable")!.textContent = formatXlm(withdrawable);

    renderInvoices();
    updatedEl.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    listEl.innerHTML = `<div class="error">Error loading invoices: ${message}</div>`;
  }
}

document.getElementById("refresh-btn")?.addEventListener("click", () => void loadInvoices());

document.querySelectorAll(".filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    activeFilter = btn.getAttribute("data-filter") ?? "All";
    renderInvoices();
  });
});

document.getElementById("search-input")?.addEventListener("input", (e) => {
  searchQuery = (e.target as HTMLInputElement).value;
  renderInvoices();
});

document.getElementById("preview-id")?.addEventListener("input", updatePreview);

document.getElementById("preview-copy-btn")?.addEventListener("click", async () => {
  const val = document.getElementById("preview-w")?.textContent ?? "";
  if (val.startsWith("W") && navigator.clipboard) {
    await navigator.clipboard.writeText(val);
    const btn = document.getElementById("preview-copy-btn")!;
    btn.textContent = "Copied!";
    setTimeout(() => {
      btn.textContent = "Copy W";
    }, 1200);
  }
});

document.getElementById("preview-qr-btn")?.addEventListener("click", () => {
  const id = (document.getElementById("preview-id") as HTMLInputElement)?.value ?? "";
  const w = document.getElementById("preview-w")?.textContent ?? "";
  if (w.startsWith("W")) void openQrModal(`Preview Invoice #${id}`, w);
});

document.getElementById("qr-close-btn")?.addEventListener("click", () => {
  document.getElementById("qr-modal")?.classList.remove("open");
});

document.getElementById("qr-modal")?.addEventListener("click", (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById("qr-modal")?.classList.remove("open");
  }
});

void loadInvoices();
