import {
  Account,
  Address,
  Contract,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  getNetworkDetails,
  isConnected,
  requestAccess,
  signTransaction,
} from "@stellar/freighter-api";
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
  tokenId: string;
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
let contractAdmin: string | null = null;
let connectedAddress: string | null = null;
let allInvoices: InvoiceView[] = [];
let activeFilter = "All";
let searchQuery = "";

function formatXlm(stroops: bigint): string {
  const n = Number(stroops) / 1e7;
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 7 })} XLM`;
}

function xlmToStroops(xlmStr: string): bigint {
  const val = Number(xlmStr);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error("Enter a positive XLM amount.");
  }
  return BigInt(Math.round(val * 1e7));
}

function showBanner(html: string, isError = false): void {
  const banner = document.getElementById("tx-banner")!;
  banner.innerHTML = html;
  banner.className = isError ? "tx-banner open err" : "tx-banner open";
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

async function sendWithFreighter(op: xdr.Operation): Promise<string> {
  if (!activeConfig) throw new Error("Contract config not loaded");
  if (!connectedAddress) throw new Error("Connect your Freighter wallet first.");

  const server = new rpc.Server(activeConfig.rpcUrl);
  const sourceAccount = await server.getAccount(connectedAddress);
  const tx = new TransactionBuilder(sourceAccount, {
    fee: "100000",
    networkPassphrase: activeConfig.networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  const signed = await signTransaction(prepared.toXDR(), {
    address: connectedAddress,
    networkPassphrase: activeConfig.networkPassphrase,
  });
  if (signed.error || !signed.signedTxXdr) {
    throw new Error(signed.error?.message ?? "Freighter signing rejected");
  }

  const parsedSigned = TransactionBuilder.fromXDR(
    signed.signedTxXdr,
    activeConfig.networkPassphrase
  );
  const sendRes = await server.sendTransaction(parsedSigned);
  if (sendRes.status !== "PENDING") {
    throw new Error(`Transaction rejected: ${sendRes.status}`);
  }

  let getRes = await server.getTransaction(sendRes.hash);
  while (getRes.status === "NOT_FOUND") {
    await new Promise((r) => setTimeout(r, 1500));
    getRes = await server.getTransaction(sendRes.hash);
  }
  if (getRes.status !== "SUCCESS") {
    throw new Error(`Transaction failed (${getRes.status})`);
  }
  return sendRes.hash;
}

async function discoverRecentTxLinks(
  server: rpc.Server,
  cfg: WebConfig
): Promise<Record<string, { paymentTxHash?: string; recordTxHash?: string }>> {
  const discovered: Record<string, { paymentTxHash?: string; recordTxHash?: string }> = {};
  try {
    const latest = await server.getLatestLedger();
    const startLedger = Math.max(1, latest.sequence - 5000);
    const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
    const destTopic = new Address(cfg.contractId).toScVal().toXDR("base64");

    const [sacEvents, paytagEvents] = await Promise.all([
      server.getEvents({
        startLedger,
        limit: 100,
        filters: [
          {
            type: "contract",
            contractIds: [cfg.tokenId],
            topics: [[transferTopic, "*", destTopic, "**"]],
          },
        ],
      }),
      server.getEvents({
        startLedger,
        limit: 100,
        filters: [{ type: "contract", contractIds: [cfg.contractId] }],
      }),
    ]);

    for (const ev of sacEvents.events) {
      const val = scValToNative(ev.value) as Record<string, unknown> | null;
      if (val && typeof val === "object" && val.to_muxed_id !== undefined) {
        const idStr = String(val.to_muxed_id);
        discovered[idStr] = { ...discovered[idStr], paymentTxHash: ev.txHash };
      }
    }

    for (const ev of paytagEvents.events) {
      const topics = ev.topic.map((t) => scValToNative(t) as unknown);
      if (topics[1] === "payment_recorded") {
        const val = scValToNative(ev.value) as Record<string, unknown> | null;
        if (val && typeof val === "object" && val.id !== undefined) {
          const idStr = String(val.id);
          discovered[idStr] = { ...discovered[idStr], recordTxHash: ev.txHash };
        }
      }
    }
  } catch {
    // Non-fatal: fall back to config.json txLinks if RPC window is pruned
  }
  return discovered;
}

function updateAdminVisibility(): void {
  const panel = document.getElementById("admin-panel");
  if (!panel) return;
  if (connectedAddress && contractAdmin && connectedAddress === contractAdmin) {
    panel.classList.add("open");
  } else {
    panel.classList.remove("open");
  }
}

async function connectWallet(): Promise<void> {
  try {
    const conn = await Promise.race([
      isConnected(),
      new Promise<{ isConnected: boolean }>((resolve) =>
        setTimeout(() => resolve({ isConnected: false }), 2500)
      ),
    ]);
    if (!conn.isConnected) {
      showBanner(
        `Freighter wallet extension not detected. Install <a href="https://www.freighter.app/" target="_blank" rel="noopener noreferrer">Freighter</a> and switch it to <strong>Testnet</strong> to sign real transactions.`,
        true
      );
      return;
    }
    const access = await requestAccess();
    if (access.error || !access.address) {
      throw new Error(access.error?.message ?? "Wallet access denied");
    }
    connectedAddress = access.address;
    const pill = document.getElementById("wallet-pill")!;
    pill.textContent = `${connectedAddress.slice(0, 6)}…${connectedAddress.slice(-6)}`;
    pill.style.display = "inline-flex";
    document.getElementById("connect-wallet-btn")!.textContent = "Wallet Connected";
    updateAdminVisibility();

    const net = await getNetworkDetails();
    if (
      activeConfig &&
      net.networkPassphrase &&
      net.networkPassphrase !== activeConfig.networkPassphrase
    ) {
      showBanner(
        `Connected <span class="mono">${connectedAddress}</span>, but your wallet is on <strong>${net.network || "another network"}</strong>. Please switch your wallet to <strong>Testnet</strong>.`,
        true
      );
      return;
    }

    showBanner(`Connected wallet <span class="mono">${connectedAddress}</span> (Testnet).`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showBanner(`Wallet connection failed: ${msg}`, true);
  }
}

async function openQrModal(title: string, wAddress: string, amountXlm?: string): Promise<void> {
  const modal = document.getElementById("qr-modal")!;
  const titleEl = document.getElementById("qr-title")!;
  const imgEl = document.getElementById("qr-img") as HTMLImageElement;
  const addrEl = document.getElementById("qr-addr")!;
  const sep7El = document.getElementById("qr-sep7");

  titleEl.textContent = title;
  addrEl.textContent = wAddress;
  const sep7 = amountXlm
    ? `web+stellar:pay?destination=${wAddress}&amount=${amountXlm}`
    : `web+stellar:pay?destination=${wAddress}`;
  if (sep7El) sep7El.textContent = sep7;
  imgEl.src = await QRCode.toDataURL(wAddress, { width: 240, margin: 1 });
  modal.classList.add("open");
}

function updatePreview(): void {
  const input = document.getElementById("preview-id") as HTMLInputElement | null;
  const out = document.getElementById("preview-w");
  const sep7Out = document.getElementById("preview-sep7");
  if (!input || !out || !activeConfig) return;

  const raw = input.value.trim();
  if (!/^\d+$/.test(raw)) {
    out.textContent = "Enter a non-negative integer invoice ID.";
    if (sep7Out) sep7Out.textContent = "—";
    return;
  }
  try {
    const w = encodeMuxedContractAddress(activeConfig.contractId, raw);
    out.textContent = w;
    if (sep7Out) sep7Out.textContent = `web+stellar:pay?destination=${w}`;
  } catch (err) {
    out.textContent = err instanceof Error ? err.message : "Invalid ID";
  }
}

function exportCsv(): void {
  const header = "invoice_id,status,expected_stroops,paid_stroops,w_address,payment_tx,record_tx";
  const rows = allInvoices.map((i) =>
    [
      i.id,
      i.status,
      i.amount.toString(),
      i.paid.toString(),
      i.wAddress,
      i.paymentTxHash ?? "",
      i.recordTxHash ?? "",
    ].join(",")
  );
  const blob = new Blob([[header, ...rows].join("\n") + "\n"], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "paytag-invoices.csv";
  a.click();
  URL.revokeObjectURL(url);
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
    const remaining = inv.amount > inv.paid ? inv.amount - inv.paid : inv.amount;
    const defaultXlm = (Number(remaining) / 1e7).toString();

    const card = document.createElement("article");
    card.className = "card";
    card.innerHTML = `
      <div class="card-top">
        <div class="inv-title">
          <span class="inv-id">Invoice #${inv.id}</span>
          <span class="status status-${inv.status}">${inv.status}</span>
        </div>
        <button class="btn-xs share-btn" type="button" data-share="${inv.id}">Copy Link</button>
      </div>
      <div class="amounts">
        <span><span class="muted">Expected:</span> <strong>${formatXlm(inv.amount)}</strong> <span class="muted">(${inv.amount})</span></span>
        <span><span class="muted">Paid:</span> <strong>${formatXlm(inv.paid)}</strong> <span class="muted">(${inv.paid})</span></span>
      </div>
      <div class="progress-track" aria-hidden="true">
        <div class="progress-fill ${inv.status}" style="width: ${pct}%"></div>
      </div>
      <div class="w-box">
        <span class="mono">${inv.wAddress}</span>
        <div class="w-actions">
          <button class="btn-xs copy-btn" type="button" data-copy="${inv.wAddress}">Copy W</button>
          <button class="btn-xs qr-btn" type="button" data-id="${inv.id}" data-w="${inv.wAddress}" data-amt="${defaultXlm}">QR</button>
        </div>
      </div>
      <div class="card-footer">
        <div class="pay-row">
          <input class="input pay-input" type="number" min="0.0000001" step="any" value="${defaultXlm}" data-pay-input="${inv.id}" aria-label="Pay XLM amount for invoice ${inv.id}" />
          <button class="btn-secondary pay-btn" type="button" data-pay-id="${inv.id}" data-pay-w="${inv.wAddress}">Pay with Freighter</button>
        </div>
        <div class="links">
          ${
            inv.paymentTxHash
              ? `<a href="https://stellar.expert/explorer/testnet/tx/${inv.paymentTxHash}" target="_blank" rel="noopener noreferrer">Payment Tx (${inv.paymentTxHash.slice(0, 8)}…)</a>`
              : `<span class="muted">Awaiting payment</span>`
          }
          ${
            inv.recordTxHash
              ? `<a href="https://stellar.expert/explorer/testnet/tx/${inv.recordTxHash}" target="_blank" rel="noopener noreferrer">Record Tx (${inv.recordTxHash.slice(0, 8)}…)</a>`
              : ""
          }
        </div>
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
      const amt = btn.getAttribute("data-amt") ?? undefined;
      if (w) void openQrModal(`Invoice #${id}`, w, amt);
    });
  });

  document.querySelectorAll(".share-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-share") ?? "";
      const url = new URL(window.location.href);
      url.searchParams.set("invoice", id);
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(url.toString());
        btn.textContent = "Copied!";
        setTimeout(() => {
          btn.textContent = "Copy Link";
        }, 1200);
      }
    });
  });

  document.querySelectorAll(".pay-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-pay-id") ?? "";
      const w = btn.getAttribute("data-pay-w") ?? "";
      const input = document.querySelector(`[data-pay-input="${id}"]`) as HTMLInputElement | null;
      if (!activeConfig || !input) return;

      try {
        if (!connectedAddress) {
          await connectWallet();
          if (!connectedAddress) return;
        }
        const stroops = xlmToStroops(input.value);
        btn.textContent = "Signing...";
        (btn as HTMLButtonElement).disabled = true;

        const tokenSac = new Contract(activeConfig.tokenId);
        const txHash = await sendWithFreighter(
          tokenSac.call(
            "transfer",
            new Address(connectedAddress).toScVal(),
            Address.fromString(w).toScVal(),
            nativeToScVal(stroops, { type: "i128" })
          )
        );

        showBanner(
          `Payment submitted for Invoice #${id}! Tx: <a href="https://stellar.expert/explorer/testnet/tx/${txHash}" target="_blank" rel="noopener noreferrer" class="mono">${txHash}</a> (waiting for watcher to call <code>record_payment</code>).`
        );
        await loadInvoices();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showBanner(`Payment failed: ${msg}`, true);
      } finally {
        btn.textContent = "Pay with Freighter";
        (btn as HTMLButtonElement).disabled = false;
      }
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
    const tokenLink = document.getElementById("token-link") as HTMLAnchorElement | null;
    if (tokenLink && cfg.tokenId) {
      tokenLink.textContent = cfg.tokenId;
      tokenLink.href = `https://stellar.expert/explorer/testnet/contract/${cfg.tokenId}`;
    }

    const server = new rpc.Server(cfg.rpcUrl);
    const contract = new Contract(cfg.contractId);

    const [idsRaw, withdrawableRaw, configRaw, discoveredLinks] = await Promise.all([
      simulateRead(server, cfg.networkPassphrase, contract.call("list_invoice_ids")),
      simulateRead(server, cfg.networkPassphrase, contract.call("get_withdrawable")),
      simulateRead(server, cfg.networkPassphrase, contract.call("get_config")),
      discoverRecentTxLinks(server, cfg),
    ]);

    const cfgObj = configRaw as { admin?: string } | null;
    contractAdmin = cfgObj?.admin ? String(cfgObj.admin) : null;
    updateAdminVisibility();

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
      const staticLinks = cfg.txLinks?.[idStr] ?? {};
      const liveLinks = discoveredLinks[idStr] ?? {};
      return {
        id: idStr,
        amount: BigInt(inv.amount),
        paid: BigInt(inv.paid),
        status,
        wAddress: encodeMuxedContractAddress(cfg.contractId, idStr),
        paymentTxHash: liveLinks.paymentTxHash ?? staticLinks.paymentTxHash,
        recordTxHash: liveLinks.recordTxHash ?? staticLinks.recordTxHash,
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

document.getElementById("connect-wallet-btn")?.addEventListener("click", () => void connectWallet());
document.getElementById("refresh-btn")?.addEventListener("click", () => void loadInvoices());
document.getElementById("export-csv-btn")?.addEventListener("click", exportCsv);

const initialInvoiceParam = new URLSearchParams(window.location.search).get("invoice");
if (initialInvoiceParam) {
  searchQuery = initialInvoiceParam;
  const searchEl = document.getElementById("search-input") as HTMLInputElement | null;
  if (searchEl) searchEl.value = initialInvoiceParam;
}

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

document.getElementById("admin-create-btn")?.addEventListener("click", async () => {
  if (!activeConfig) return;
  try {
    const id = BigInt((document.getElementById("admin-create-id") as HTMLInputElement).value);
    const stroops = xlmToStroops((document.getElementById("admin-create-amount") as HTMLInputElement).value);
    const paytag = new Contract(activeConfig.contractId);
    const txHash = await sendWithFreighter(
      paytag.call("create_invoice", nativeToScVal(id, { type: "u64" }), nativeToScVal(stroops, { type: "i128" }))
    );
    showBanner(`Created Invoice #${id}! Tx: <a href="https://stellar.expert/explorer/testnet/tx/${txHash}" target="_blank" rel="noopener noreferrer" class="mono">${txHash}</a>`);
    await loadInvoices();
  } catch (err) {
    showBanner(`Create invoice failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
});

document.getElementById("admin-refund-btn")?.addEventListener("click", async () => {
  if (!activeConfig) return;
  try {
    const id = BigInt((document.getElementById("admin-refund-id") as HTMLInputElement).value);
    const to = (document.getElementById("admin-refund-to") as HTMLInputElement).value.trim();
    const stroops = xlmToStroops((document.getElementById("admin-refund-amount") as HTMLInputElement).value);
    const paytag = new Contract(activeConfig.contractId);
    const txHash = await sendWithFreighter(
      paytag.call(
        "refund",
        nativeToScVal(id, { type: "u64" }),
        Address.fromString(to).toScVal(),
        nativeToScVal(stroops, { type: "i128" })
      )
    );
    showBanner(`Refunded Invoice #${id}! Tx: <a href="https://stellar.expert/explorer/testnet/tx/${txHash}" target="_blank" rel="noopener noreferrer" class="mono">${txHash}</a>`);
    await loadInvoices();
  } catch (err) {
    showBanner(`Refund failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
});

document.getElementById("admin-withdraw-btn")?.addEventListener("click", async () => {
  if (!activeConfig) return;
  try {
    const to = (document.getElementById("admin-withdraw-to") as HTMLInputElement).value.trim();
    const stroops = xlmToStroops((document.getElementById("admin-withdraw-amount") as HTMLInputElement).value);
    const paytag = new Contract(activeConfig.contractId);
    const txHash = await sendWithFreighter(
      paytag.call("withdraw", Address.fromString(to).toScVal(), nativeToScVal(stroops, { type: "i128" }))
    );
    showBanner(`Withdrew funds! Tx: <a href="https://stellar.expert/explorer/testnet/tx/${txHash}" target="_blank" rel="noopener noreferrer" class="mono">${txHash}</a>`);
    await loadInvoices();
  } catch (err) {
    showBanner(`Withdraw failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
});

void loadInvoices();
