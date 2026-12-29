# PayTag

**PayTag** gives every merchant invoice its own **muxed contract address (`W...`, CAP-84, Stellar Protocol 30)** while routing all payments into **one shared Soroban contract**. Built for **Stellar Hacks: Full Orbit**.

## Links

- **Repository**: https://github.com/Shashiverm/paytag
- **Live Web Dashboard**: https://paytag.netlify.app/
- **YouTube Demo Video**: `https://youtu.be/v_Wqg-9O9uI`
- **Hackathon**: https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail

## Screenshots

### Desktop Dashboard
![PayTag Desktop Dashboard](docs/screenshots/desktop.png)

### Mobile Dashboard (`390×844`)
![PayTag Mobile Dashboard](docs/screenshots/mobile.png)

## What It Does & Who It Is For

- **For merchants & payment processors on Stellar**: Instead of deploying one contract per invoice or relying on customers to type an error-prone memo, each invoice `#id` maps deterministically to a unique `W...` address (`encodeMuxedContractAddress(contractId, id)`).
- **Single vault, automatic reconciliation**: Customers send XLM (via its Stellar Asset Contract) directly to the invoice's `W...` address. All funds land in the single `PayTagContract`, and the SAC `transfer` event emits `to_muxed_id: id` in its event payload.
- **Invoice lifecycle & safety**: Tracks `Open`, `Underpaid`, `Paid`, and `Overpaid` states (partial payments add up), prevents duplicate event recording via `event_id`, caps refunds to recorded payments, and prevents `withdraw` from taking funds locked on `Underpaid` invoices.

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
                                            Web Dashboard (read-only RPC, no secrets)
```

1. **Soroban Contract (`contracts/paytag/src/lib.rs`)**: Rust (`soroban-sdk` v30.1.0). Stores `admin`, `watcher`, and `token` once in `__constructor`, manages invoices, enforces `Underpaid` lockup on `withdraw`, emits `#[contractevent]`s, and extends instance/persistent storage TTLs.
2. **TypeScript Watcher (`watcher/lib.ts`, `watcher/index.ts`)**: Uses `@stellar/stellar-sdk` v17.5.0. Polls `getEvents` filtered to the configured token contract and destination contract ID, extracts `to_muxed_id`, skips duplicates, logs unknown invoice IDs for manual review, calls `record_payment`, and persists the RPC cursor.
3. **Web Dashboard (`web/index.html`, `web/app.ts`)**: Mobile-friendly dashboard (zero secret keys in the browser) that queries Stellar Testnet RPC directly for invoice states, `get_withdrawable()`, and recent `getEvents` transaction links, supports **Freighter wallet** (`@stellar/freighter-api`) for real on-chain payments and admin actions (`create_invoice`, `refund`, `withdraw`), and includes status filters, search, a scannable `W...` QR code modal, and a deterministic `W...` address previewer.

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

### 2. Install JS Dependencies, Bundle Web UI & Typecheck

```bash
npm install
npm run build:web
npm run typecheck
```

### 3. Run the One-Command End-to-End Testnet Demo

```bash
npm run demo
```

This funds fresh Testnet accounts via Friendbot, deploys `PayTagContract`, creates 3 invoices, pays them **in full**, **partly**, and **over** via their `W...` addresses, runs the watcher (including a second cursor-resumed poll to prove deduplication), prints all transaction hashes, and updates `web/config.json`.

### 4. Run the Standalone Watcher

Copy `.env.example` to `.env`, fill in `PAYTAG_CONTRACT_ID`, `PAYTAG_TOKEN_ID`, and `WATCHER_SECRET`, then run:

```bash
npm run watcher
```

### 5. View the Web Dashboard

Serve the `web/` directory with any static file server (for example `npx serve web`) and open it in your browser.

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
