/**
 * Top-up seed: two extra markets closing after judging starts (Dec 14-15),
 * so the live demo always has open markets with real pools.
 */
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  chainNow,
  connect,
  ensureBalance,
  loadRoles,
  programId,
  rpcUrl,
  sendIx,
} from "./common.ts";
import {
  SIDE_NO,
  SIDE_YES,
  buildCreateMarketIx,
  buildPlaceBetIx,
} from "../program/verity.ts";

const MARKETS = [
  {
    question: "Will SOL outperform ETH over the next 7 days?",
    category: "Crypto",
    closeInDays: 9,
    bets: [
      { who: "bettor1", side: SIDE_YES, sol: 0.15 },
      { who: "bettor2", side: SIDE_NO, sol: 0.1 },
    ],
  },
  {
    question: "Will a new all-time high for total Solana DEX volume print this month?",
    category: "Crypto",
    closeInDays: 10,
    bets: [
      { who: "bettor2", side: SIDE_YES, sol: 0.12 },
      { who: "bettor1", side: SIDE_YES, sol: 0.08 },
      { who: "bettor2", side: SIDE_NO, sol: 0.05 },
    ],
  },
] as const;

async function main() {
  const conn = connect();
  const pid = programId();
  const roles = loadRoles();
  console.log(`RPC: ${rpcUrl()}\nProgram: ${pid.toBase58()}`);
  await ensureBalance(conn, roles.creator, 0.3);
  await ensureBalance(conn, roles.bettor1, 0.3);
  await ensureBalance(conn, roles.bettor2, 0.3);
  const now = await chainNow(conn);
  const out = [];
  for (let i = 0; i < MARKETS.length; i++) {
    const spec = MARKETS[i];
    const marketId = BigInt(now) * 1000n + BigInt(500 + i);
    const create = buildCreateMarketIx(pid, roles.creator.publicKey, {
      marketId,
      closeTs: BigInt(now + spec.closeInDays * 86400),
      disputeSecs: 3600n,
      creatorFeeBps: 200,
      bondAmount: BigInt(Math.round(0.05 * LAMPORTS_PER_SOL)),
      resolver: roles.resolver.publicKey,
      arbiter: roles.arbiter.publicKey,
      question: spec.question,
      category: spec.category,
    });
    const createTx = await sendIx(conn, create.ix, [roles.creator]);
    console.log(`create "${spec.question}" ${createTx}`);
    const betTxs: string[] = [];
    for (const bet of spec.bets) {
      const bettor = roles[bet.who as "bettor1" | "bettor2"];
      const ix = buildPlaceBetIx(
        pid,
        bettor.publicKey,
        create.market,
        bet.side,
        BigInt(Math.round(bet.sol * LAMPORTS_PER_SOL)),
      );
      const sig = await sendIx(conn, ix.ix, [bettor]);
      betTxs.push(sig);
      console.log(`  bet ${bet.who} ${bet.side === SIDE_YES ? "YES" : "NO"} ${bet.sol} ${sig}`);
    }
    out.push({ question: spec.question, market: create.market.toBase58(), createTx, betTxs });
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
