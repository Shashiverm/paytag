# PayTag

**PayTag** gives every merchant invoice its own **CAP-84 muxed contract address (`W...`, Stellar Protocol 30)** while routing all payments into **one shared Soroban contract**. Built for **Stellar Hacks: Full Orbit**.

## Submission Links

- **GitHub Repository**: https://github.com/Shashiverm/paytag
- **Demo Walkthrough Video (with English Captions)**: [Watch / Download Video (.webm, 4.8 MB)](https://github.com/Shashiverm/paytag/raw/master/docs/demo/paytag-demo.webm) · [English Subtitles (.srt)](docs/demo/paytag-demo.en.srt)
- **Live Web Dashboard**: https://paytag-sandy.vercel.app/
<!-- - **YouTube Demo Video**: `TODO: Upload docs/demo/paytag-demo.webm to YouTube and paste link here` -->
- **Hackathon**: https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail

## Screenshots

### Desktop Ledger (`1280×900`)
![PayTag Desktop Ledger](docs/screenshots/desktop.png)

### Mobile Ledger (`390×844`)
![PayTag Mobile Ledger](docs/screenshots/mobile.png)

## Problem & Solution

- **The Problem**: Merchants and payment processors on Soroban struggle to reconcile which customer paid which invoice without deploying a separate contract per invoice or relying on error-prone manual memos.
- **The Solution (Protocol 30 / CAP-84)**: Each invoice `#id` maps deterministically to a unique `W...` address (`encodeMuxedContractAddress(contractId, id)`). Customers send XLM (via its Stellar Asset Contract) to the invoice's `W...` address. All funds settle into one `PayTagContract`, while the SAC `transfer` event emits `to_muxed_id: id` for automatic reconciliation.

## Key Features

- **Soroban Smart Contract (`contracts/paytag/src/lib.rs`, `soroban-sdk` v30.1.0)**:
  - Sets `admin`, `watcher`, and `token` once at deployment (`__constructor`).
  - `create_invoice(id, amount)`: admin-only, unique `u64` ID, `amount > 0`.
  - `record_payment(id, amount, event_id)`: watcher-only, idempotent per `event_id`.
  - Tracks `Open`, `Underpaid`, `Paid`, and `Overpaid` statuses; partial payments accumulate.
  - `refund(id, to, amount)`: admin-only, never exceeds net recorded payments for that invoice.
  - `withdraw(to, amount)`: admin-only, enforces `balance - total_underpaid_locked` so funds owed on `Underpaid` invoices cannot be withdrawn.
  - Emits `#[contractevent]`s, uses typed `#[contracterror]`s, and extends instance & persistent storage TTLs.
- **TypeScript Event Watcher (`watcher/lib.ts`, `watcher/index.ts`, `@stellar/stellar-sdk` v17.5.0)**:
  - Polls Stellar RPC `getEvents` filtered to the configured token SAC and `transfer` events targeting `PayTagContract` where `to_muxed_id` is present.
  - Calls `record_payment`, persists the RPC cursor to disk so restarts never double-count, and logs unknown invoice IDs for manual review.
- **Merchant Web Dashboard (`web/index.html`, `web/app.ts`)**:
  - Clean financial-ledger UI (desktop 2-column workspace + mobile-responsive).
  - Live on-chain KPIs (`Invoices`, `Total Collected`, `Withdrawable` via `get_withdrawable()`), plus **Live (10s)** auto-refresh.
  - Status filter tabs, search (`#ID` or `W...`), shareable `?invoice=<id>` links, 1-click **CSV Export**, and printable/JSON **Receipt** modal.
  - **CAP-84 `W`-Address Inspector**: derive `W...` addresses, **SEP-0007** `web+stellar:pay` URIs, scannable QR codes, and live on-chain `get_invoice` lookup (`Check`).
  - **Recent On-Chain Events** feed displaying live `PayTagContract` and XLM SAC events with Stellar Expert links.
  - **Freighter / Varial Wallet Integration** (`@stellar/freighter-api`): real Testnet XLM payments (`Pay with Freighter`), live wallet XLM balance, 1-click Testnet Friendbot funding (`Fund XLM`), and admin actions (`create_invoice`, `refund`, `withdraw`) with **zero secret keys in the browser**.
  - **Global & User-Controlled Workspace**: 1-click **Deploy My Own PayTag Contract** directly from your browser wallet (using the verified on-chain Wasm hash), switch to any `C...` contract ID (`?contract=...` or sidebar loader), and toggle global fiat reference display (`XLM`, `USD`, `EUR`, `GBP`, `INR` via live CoinGecko rates).

## Architecture

```
Payer ──(SAC transfer to W... address)──▶ Stellar Asset Contract (XLM SAC)
                                                │
                                                ├─ deposits funds into PayTagContract (C...)
                                                └─ emits transfer event { amount, to_muxed_id }
                                                        │
                                                        ▼
                                            PayTag Watcher (TypeScript)
                                                │  polls getEvents + saves cursor
                                                ▼
                                            PayTagContract.record_payment(id, amount, event_id)
                                                        │
                                                        ▼
                                            Web Dashboard (RPC read + Freighter signing)
```

## Important Disclaimers & Limitations

- **Trusted watcher**: The `watcher` address is trusted to accurately report `transfer` events by calling `record_payment(id, amount, event_id)`.
- **Wallet support**: Many Stellar wallets may not yet support sending to `W...` muxed contract addresses (CAP-84 / Protocol 30).
- **Testnet only & unaudited**: This project is for **Stellar Testnet only** and has **not been audited**. Do not use on Mainnet or with real funds.

## How to Run

### Prerequisites

- `stellar-cli` v30+ (`stellar 30.1.0` verified)
- Rust + `wasm32v1-none` target (`cargo test` / `stellar contract build`)
- Node.js 20+ and npm (`@stellar/stellar-sdk` v17.5.0)

### 1. Run Contract Unit Tests & Build Wasm

```bash
cargo test
stellar contract build
```

### 2. Install JS Dependencies & Typecheck

```bash
npm install
npm run typecheck
```

### 3. Run the One-Command End-to-End Testnet Demo

```bash
npm run demo
```

Funds fresh Testnet accounts via Friendbot, deploys `PayTagContract`, creates 3 invoices, pays them **in full**, **partly**, and **over** via their `W...` addresses, runs the watcher (including a second cursor-resumed poll to prove deduplication), prints all transaction hashes, and updates `web/config.json`.

### 4. Run the Web Dashboard Locally

```bash
npm run dev
```

Bundles `web/app.ts` into `web/app.js` and serves the dashboard at `http://127.0.0.1:4173`.

### 5. Run the Standalone Watcher

Copy `.env.example` to `.env`, fill in `PAYTAG_CONTRACT_ID`, `PAYTAG_TOKEN_ID`, and `WATCHER_SECRET`, then run:

```bash
npm run watcher
```

## Deployed Testnet Contract IDs & Real Transaction Hashes

### Step 1 Minimal Proof
- **Contract ID**: `CDOLOI2EZIMAMRPL47ROVJUK3SQV4LYTJOGNWGYRQNX6CH3QXCWZAR47`
- **XLM SAC Transfer to `W` Address (`id=42`)**: [`e4f998bb7e5b015f26f0492047c00e694ddc53b1c8556d99a519bbcd504c36b7`](https://stellar.expert/explorer/testnet/tx/e4f998bb7e5b015f26f0492047c00e694ddc53b1c8556d99a519bbcd504c36b7)

### PayTag Demo Deployment (Stellar Testnet)
- **PayTag Contract ID**: `CBG4JNUL4INGUMI6GS355QYORXMGMZKSHQJD36PARD7QXMBFSDHFLWBW`
- **Deploy Transaction**: [`e49bddae50bcaad9444e591dc7efe93e03bf8b8b3accf9cd2e04f80109b84bbe`](https://stellar.expert/explorer/testnet/tx/e49bddae50bcaad9444e591dc7efe93e03bf8b8b3accf9cd2e04f80109b84bbe)
- **Token (Testnet XLM SAC)**: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`

| Invoice | Status | Expected / Paid (stroops) | `W` Address | Payment Tx | Watcher `record_payment` Tx |
|---|---|---|---|---|---|
| `#17984623131` | `Paid` | `10000000` / `10000000` | `WBG4JNUL4INGUMI6GS355QYORXMGMZKSHQJD36PARD7QXMBFSDHFKAAAAACC754SDPGFA` | [`ef9299cd...`](https://stellar.expert/explorer/testnet/tx/ef9299cd750db88102912021688b969542f95fd45efc1c20cad67f47f62afa85) | [`f3a70f30...`](https://stellar.expert/explorer/testnet/tx/f3a70f30060908429785a50d62f71db8eec7a42cd1735306ecd7728fbe42ce55) |
| `#17984623132` | `Underpaid` | `10000000` / `4000000` | `WBG4JNUL4INGUMI6GS355QYORXMGMZKSHQJD36PARD7QXMBFSDHFKAAAAACC754SDQVSA` | [`239a03af...`](https://stellar.expert/explorer/testnet/tx/239a03af8d00e76a1f2e1298fa9bfe230991a902dbc032219bf8275bf1024c83) | [`578597fa...`](https://stellar.expert/explorer/testnet/tx/578597fa7bdeeedf9d811521030ad14fe87b5b64260a27365ec703188a8b66c4) |
| `#17984623133` | `Overpaid` | `10000000` / `15000000` | `WBG4JNUL4INGUMI6GS355QYORXMGMZKSHQJD36PARD7QXMBFSDHFKAAAAACC754SDUFDA` | [`80c3854c...`](https://stellar.expert/explorer/testnet/tx/80c3854cb9d9783942eb7ac16513ddd3477eb9cc2b019724f2a98be6318f787c) | [`a612526a...`](https://stellar.expert/explorer/testnet/tx/a612526a352fc4aad1337b282035c53c0adf74095329ff0b7620a4f434e0f17b) |
