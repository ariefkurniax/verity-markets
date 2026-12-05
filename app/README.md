# Verity Markets — Frontend

Prediction markets anyone can launch, everyone can verify. Vite + React + TypeScript
frontend for the Verity Markets Solana program (devnet).

## Run

```bash
npm install
cp .env.example .env   # set VITE_PROGRAM_ID to the deployed devnet program
npm run dev            # http://localhost:5173
```

Production build: `npm run build` (output in `dist/`).

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `VITE_RPC_URL` | `https://api.devnet.solana.com` | Solana RPC endpoint |
| `VITE_PROGRAM_ID` | placeholder | Verity Markets program ID on devnet |

## Wallets

- **Phantom / Solflare**: injected providers (`window.solana` / `window.solflare`).
- **Demo wallet (devnet)**: a keypair generated in the browser and stored in
  `localStorage`, with a 1 SOL airdrop button — for judges without a wallet.
  Test SOL only; never send real funds to it.

## How it works

- Markets are read live from chain with `getProgramAccounts` and parsed with the
  fixed-layout parser in `src/lib/verity.ts` (manual little-endian encoding,
  `@solana/web3.js` only — no Anchor).
- Every action (create, bet, propose, dispute, finalize, arbitrate, claim,
  claim fee, cancel) builds the real instruction per `hidden_files/build-spec.md`.
- Activity feed comes from recent program transactions and their program logs.
- All addresses and transactions link to Solana Explorer (devnet).

No mock data: if the program has no markets, the UI shows an honest empty state.
