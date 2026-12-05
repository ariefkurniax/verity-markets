/**
 * Seed demo markets on devnet (or RPC_URL). Creates 3 markets with the
 * creator/resolver/arbiter role keypairs and places a few starter bets so
 * the frontend shows live pools. Prints every transaction signature.
 *
 * Usage: npm run seed   (RPC_URL, PROGRAM_ID env overrides supported)
 */
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  buildCreateMarketIx,
  buildPlaceBetIx,
  SIDE_NO,
  SIDE_YES,
} from "../program/verity.js";
import {
  chainNow,
  connect,
  ensureBalance,
  loadRoles,
  programId,
  rpcUrl,
  sendIx,
} from "./common.js";

const BOND = BigInt(Math.round(0.05 * LAMPORTS_PER_SOL));

interface SeedMarket {
  question: string;
  category: string;
  closeInSecs: number;
  bets: { bettor: "bettor1" | "bettor2"; side: number; sol: number }[];
}

const SEEDS: SeedMarket[] = [
  {
    question: "Will SOL close above $250 this week?",
    category: "Crypto",
    closeInSecs: 3 * 24 * 3600,
    bets: [
      { bettor: "bettor1", side: SIDE_YES, sol: 0.2 },
      { bettor: "bettor2", side: SIDE_NO, sol: 0.15 },
    ],
  },
  {
    question: "Will Indonesia win its next World Cup qualifier?",
    category: "Sports",
    closeInSecs: 5 * 24 * 3600,
    bets: [
      { bettor: "bettor1", side: SIDE_YES, sol: 0.1 },
      { bettor: "bettor2", side: SIDE_YES, sol: 0.05 },
      { bettor: "bettor2", side: SIDE_NO, sol: 0.08 },
    ],
  },
  {
    question: "Will Bitcoin dominance stay above 55% this month?",
    category: "Crypto",
    closeInSecs: 7 * 24 * 3600,
    bets: [{ bettor: "bettor1", side: SIDE_NO, sol: 0.12 }],
  },
];

async function main(): Promise<void> {
  const conn = connect();
  const pid = programId();
  const roles = loadRoles();
  console.log(`RPC: ${rpcUrl()}`);
  console.log(`Program: ${pid.toBase58()}`);

  await ensureBalance(conn, roles.creator, 1);
  await ensureBalance(conn, roles.bettor1, 1);
  await ensureBalance(conn, roles.bettor2, 1);

  const now = await chainNow(conn);
  const baseId = BigInt(now);
  const results: Record<string, unknown>[] = [];

  for (let i = 0; i < SEEDS.length; i++) {
    const seed = SEEDS[i];
    const marketId = baseId + BigInt(i);
    const { ix, market, vault } = buildCreateMarketIx(pid, roles.creator.publicKey, {
      marketId,
      closeTs: BigInt(now + seed.closeInSecs),
      disputeSecs: 3600n,
      creatorFeeBps: 200,
      bondAmount: BOND,
      resolver: roles.resolver.publicKey,
      arbiter: roles.arbiter.publicKey,
      question: seed.question,
      category: seed.category,
    });
    const createSig = await sendIx(conn, ix, [roles.creator]);
    console.log(`\nMarket ${i + 1}: ${seed.question}`);
    console.log(`  market PDA: ${market.toBase58()}`);
    console.log(`  vault PDA:  ${vault.toBase58()}`);
    console.log(`  create tx:  ${createSig}`);

    const betSigs: string[] = [];
    for (const bet of seed.bets) {
      const bettor = roles[bet.bettor];
      const { ix: betIx } = buildPlaceBetIx(
        pid,
        bettor.publicKey,
        market,
        bet.side,
        BigInt(Math.round(bet.sol * LAMPORTS_PER_SOL))
      );
      const sig = await sendIx(conn, betIx, [bettor]);
      betSigs.push(sig);
      console.log(`  bet ${bet.bettor} ${bet.side === SIDE_YES ? "YES" : "NO"} ${bet.sol} SOL: ${sig}`);
    }
    results.push({
      question: seed.question,
      market: market.toBase58(),
      vault: vault.toBase58(),
      marketId: marketId.toString(),
      createTx: createSig,
      betTxs: betSigs,
    });
  }

  console.log("\n=== SEED RESULTS (JSON) ===");
  console.log(JSON.stringify(results, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
