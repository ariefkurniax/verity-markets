# Verity Markets

**Prediction markets anyone can launch, everyone can verify — built on Solana.**

Verity Markets lets anyone launch a binary prediction market in under a minute.
The creator sets the question, closing time, a resolver, an arbiter, and a
resolution bond. Bettors stake SOL into a transparent parimutuel pool; implied
probabilities update live from the pool. When the market closes, the resolver
proposes the outcome with a public evidence link and its SHA-256 hash. Anyone
can dispute during the window by matching the bond; an arbiter settles
disputes, and the losing side's bond compensates the honest party. Winners
claim proportional payouts instantly; creators earn a transparent fee.

Built for the Solana Perps & Prediction Markets Hackathon (Dec 2026).

## Why Solana

Micro-bets only make sense with sub-cent fees and instant finality. A fan
betting 0.05 SOL on a match outcome needs settlement in seconds, not a gas bill
bigger than the bet. Solana's speed and wallet-native distribution make
community prediction markets viable for the first time.

## Live on devnet

- **Program:** [`4EmQwgxJ6rFFmbEsYXqhq59rKquyhUCEhduX3sohs9hS`](https://explorer.solana.com/address/4EmQwgxJ6rFFmbEsYXqhq59rKquyhUCEhduX3sohs9hS?cluster=devnet)
- **Deploy tx:** [`4sz8RvTbBvi3NdnggXGXY3DiFvNodcHSgYh9YCb6U1zguZbMzMKjqUFFqq1Ud73qqvf8nj2WBeHgfPiXRp7KJZQ7`](https://explorer.solana.com/tx/4sz8RvTbBvi3NdnggXGXY3DiFvNodcHSgYh9YCb6U1zguZbMzMKjqUFFqq1Ud73qqvf8nj2WBeHgfPiXRp7KJZQ7?cluster=devnet)
- **Live demo:** https://ariefkurniax.github.io/verity-markets/
- **Demo video (47s):** https://github.com/ariefkurniax/verity-markets/releases/tag/v1.0.0

### End-to-end proof (devnet)

Happy path — create → bet ×2 wallets → propose → finalize → claim → fee
(market `9yrdxiZpgz6RcxHb7KqBYcRy9ESqPemGJ2ufZk196PHc`):

| Step | Transaction |
|---|---|
| Create market | [`2XmSDhCE…R3N`](https://explorer.solana.com/tx/2XmSDhCEaYr9tzKohDe1TvYwnAwuvXC4tisjjBS56sZnBNN7q7NowtPsSf2fAWKGYmQQeqTcgNiBbXB2GftnwR3N?cluster=devnet) |
| Bet YES 0.3 SOL | [`3apxULR9…8aT`](https://explorer.solana.com/tx/3apxULR9Bjef5zPWu2GFarUuSNKmz4jhh5bpVQu9Bcn17oWPwkLff9cehGHZS9LVoT53RojcpJHQawuesMF8h8aT?cluster=devnet) |
| Bet NO 0.2 SOL | [`31NF4EF5…MDzG`](https://explorer.solana.com/tx/31NF4EF5fLaG8n7e6Ae6eNLPgadQS3gF6KNLqLSpso45T1nG3PE86qUiyKGD9LHzkEBTpvKXf3SUmzRwAHThMDzG?cluster=devnet) |
| Propose YES + evidence | [`3BpiuFqY…HhjK`](https://explorer.solana.com/tx/3BpiuFqY6qavrdjTGFpjG8Ef5ye7dgwdrDahq71Nf7SyDPEnVyvTok7tQQrb7MwKoxrSiH942znwjq3BAymeHhjK?cluster=devnet) |
| Finalize | [`58BDKfEw…ixob`](https://explorer.solana.com/tx/58BDKfEw4RdCb7mE9uyz9s5g967FprkJtxqB6JTpHnMGHuKhpWGf4iLHd4DBJR6S2B3nJ8LKPstxXPPn5s6Cixob?cluster=devnet) |
| Claim 0.441 SOL | [`57tJsAMR…iJD`](https://explorer.solana.com/tx/57tJsAMRmLd8Uh82Qo6cn2MNVvxKyqtdn7mQk3doxArdo54aWk1bNMWLDDLv5u3GcnadvQFrmUozZM5np5YjmiJD?cluster=devnet) |
| Claim fee 0.012 SOL | [`3E6675Gu…hXkr`](https://explorer.solana.com/tx/3E6675GuPCFSDSWnqBpAaYfgkPAmhdmTMdekemj5YtdGsPMmsosm88QFmJvxM2F1HzjA7Qo9Jg5zv6h9weBKhXkr?cluster=devnet) |

Dispute path — wrong proposal overturned by arbiter, bonds redistributed
(disputer nets +0.05 SOL):

| Step | Transaction |
|---|---|
| Propose YES (wrong) | [`YqC9VNoe…UTC`](https://explorer.solana.com/tx/YqC9VNoeWtaaM8qMa9Ei9ooqXouygSVUCvEHNvPbKMW1wNwxXwM8JSsdBt6sEoMxSSBBTtsnCPVWBrahLN97UTC?cluster=devnet) |
| Dispute (bond posted) | [`2NHYUBAY…Ga5tD`](https://explorer.solana.com/tx/2NHYUBAYGAC7cdqtmUgTuE1ZWJfG5V5pjCvgMYMoMw4b95GYUBqnZw7hMutW41898Q2UXPRgerPqPAHxb7bGa5tD?cluster=devnet) |
| Arbitrate NO (overturn) | [`5YpLBo5r…wM8z`](https://explorer.solana.com/tx/5YpLBo5rm8XKJVNQ2G6hawRYZxoB2RRa9oPuSQvPXbAdoMDrYzjPD442vxDytHRYhZsneruTkL6PXvcV3DF4WYPw?cluster=devnet) |
| Claim winner | [`3yhtQAB9…nj4C`](https://explorer.solana.com/tx/3yhtQAB9ZZ6J89rg9BzRKgedJefn1RdrBnFQmJynVa1yKoyJyM9EE4Mt6WkRHvvxEz2qXfeShhT3frUwFa4unj4C?cluster=devnet) |

## How it works

```
Creator ──create──▶ Market PDA ──▶ Vault PDA (pools + bonds)
Bettors ──bet─────▶ Position PDAs        │
Resolver ─propose─▶ evidence URI + SHA-256 hash on-chain
Anyone ──dispute──▶ bond matched ──▶ Arbiter decides
Finalize/Arbitrate ──▶ winners claim proportional payout, creator claims fee
```

- **Parimutuel pool**: implied probability = side pool / total pool. No
  liquidity provider needed, so anyone can launch a market instantly.
- **Optimistic resolution**: resolver proposes with evidence; a dispute window
  (creator-configured, ≥60 s) lets anyone challenge by posting the same bond
  the creator staked. Undisputed proposals finalize; disputed ones go to the
  arbiter. The dispute loser forfeits their bond to the winner.
- **Safety rails**: bets close at `close_ts`; only the resolver can propose;
  only the arbiter can arbitrate; claims close the position account (rent
  returned), making double-claims impossible; zero-winning-pool and cancelled
  markets refund stakes in full; creator fee capped at 5% and taken only from
  resolved pools with winners.

## Repository layout

- `program/` — native Rust Solana program (`solana-program`), manual
  little-endian encoding, 9 instructions, custom errors, `VERITY` event logs.
  `program/verity.ts` is the TypeScript client (encoders, PDA helpers,
  parsers).
- `app/` — React + Vite web app. Reads markets from chain, connects
  Phantom/Solflare or a one-click devnet demo wallet, and drives every
  program action. No mock data.
- `scripts/` — devnet tooling: keypair generation, funding, end-to-end flow,
  dispute demo, market seeding.
- `tests/` — LiteSVM suite (51 checks) executing the real BPF artifact, plus
  the same scenarios runnable against devnet.

## Run it

Program (requires Solana platform-tools; devnet currently enables SBPF v3):

```bash
cd program
cargo build-sbf --arch v3 --tools-version v1.58
solana program deploy target/deploy/verity_markets.so \
  --program-id <program-keypair.json> --url https://api.devnet.solana.com --use-rpc
```

Tests:

```bash
npm install
npm run test:litesvm        # 51 checks, in-process SVM
RPC_URL=https://api.devnet.solana.com npm run e2e     # live devnet flow
RPC_URL=https://api.devnet.solana.com npm run seed    # seed demo markets
```

Frontend:

```bash
cd app
cp .env.example .env        # set VITE_PROGRAM_ID
npm install
npm run dev
```

## Screenshots

![Market list](docs/screenshot-markets.png)
![Market detail](docs/screenshot-detail.png)

## Roadmap

- Mainnet launch with USDC markets and creator pages
- Market templates (sports, esports, crypto milestones) and shareable links
- Resolver reputation from on-chain dispute history
- Mobile-first trading via wallet in-app browsers

## License

MIT
