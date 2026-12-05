/**
 * Full live end-to-end flow against RPC_URL (default devnet):
 * create market -> bet (2 wallets) -> propose -> wait dispute window ->
 * finalize -> claim (winner + loser) -> claim creator fee.
 * Records and prints every transaction signature as JSON.
 *
 * Usage: npm run e2e   (RPC_URL, PROGRAM_ID env overrides supported)
 */
import { createHash } from "node:crypto";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  buildClaimFeeIx,
  buildClaimIx,
  buildCreateMarketIx,
  buildFinalizeResolutionIx,
  buildPlaceBetIx,
  buildProposeResolutionIx,
  parseMarket,
  SIDE_NO,
  SIDE_YES,
} from "../program/verity.js";
import {
  balance,
  chainNow,
  connect,
  ensureBalance,
  loadRoles,
  programId,
  rpcUrl,
  sendIx,
  sol,
  waitUntilChainTs,
} from "./common.js";

async function main(): Promise<void> {
  const conn = connect();
  const pid = programId();
  const roles = loadRoles();
  const { creator, resolver, arbiter, bettor1, bettor2 } = roles;
  console.log(`RPC: ${rpcUrl()}`);
  console.log(`Program: ${pid.toBase58()}`);

  await ensureBalance(conn, creator, 1);
  await ensureBalance(conn, resolver, 0.2);
  await ensureBalance(conn, bettor1, 1);
  await ensureBalance(conn, bettor2, 1);

  const sigs: Record<string, string> = {};
  const now = await chainNow(conn);
  const marketId = BigInt(now) * 1000n + 77n;
  const closeTs = now + 25;
  const disputeSecs = 60;

  // 1. Create market (creator posts 0.05 SOL resolver bond, 2% fee).
  const { ix: createIx, market, vault } = buildCreateMarketIx(pid, creator.publicKey, {
    marketId,
    closeTs: BigInt(closeTs),
    disputeSecs: BigInt(disputeSecs),
    creatorFeeBps: 200,
    bondAmount: BigInt(Math.round(0.05 * LAMPORTS_PER_SOL)),
    resolver: resolver.publicKey,
    arbiter: arbiter.publicKey,
    question: "E2E proof: will this devnet market resolve YES?",
    category: "Proof",
  });
  sigs.createMarket = await sendIx(conn, createIx, [creator]);
  console.log(`createMarket ${sigs.createMarket}`);
  console.log(`  market ${market.toBase58()} vault ${vault.toBase58()}`);

  // 2. Bets: bettor1 YES 0.3 SOL, bettor2 NO 0.2 SOL, bettor2 YES 0.1 SOL.
  const bet1 = buildPlaceBetIx(pid, bettor1.publicKey, market, SIDE_YES, BigInt(300_000_000));
  sigs.betBettor1Yes = await sendIx(conn, bet1.ix, [bettor1]);
  console.log(`bet bettor1 YES 0.3 ${sigs.betBettor1Yes}`);
  const bet2 = buildPlaceBetIx(pid, bettor2.publicKey, market, SIDE_NO, BigInt(200_000_000));
  sigs.betBettor2No = await sendIx(conn, bet2.ix, [bettor2]);
  console.log(`bet bettor2 NO 0.2 ${sigs.betBettor2No}`);
  const bet3 = buildPlaceBetIx(pid, bettor2.publicKey, market, SIDE_YES, BigInt(100_000_000));
  sigs.betBettor2Yes = await sendIx(conn, bet3.ix, [bettor2]);
  console.log(`bet bettor2 YES 0.1 ${sigs.betBettor2Yes}`);

  // 3. Propose YES with evidence after close.
  await waitUntilChainTs(conn, closeTs + 1, "market close");
  const evidenceUri = "https://example.com/verity-e2e-evidence";
  const evidenceHash = new Uint8Array(
    createHash("sha256").update("verity-e2e-proof-yes").digest()
  );
  const proposeIx = buildProposeResolutionIx(
    pid,
    resolver.publicKey,
    market,
    SIDE_YES,
    evidenceHash,
    evidenceUri
  );
  sigs.propose = await sendIx(conn, proposeIx, [resolver]);
  console.log(`propose YES ${sigs.propose}`);

  const proposed = parseMarket(
    (await conn.getAccountInfo(market, "confirmed"))!.data
  );
  console.log(`  proposed_ts=${proposed.proposedTs} status=${proposed.status}`);

  // 4. Finalize after the dispute window.
  await waitUntilChainTs(
    conn,
    Number(proposed.proposedTs) + disputeSecs + 1,
    "dispute window end"
  );
  const resolverBefore = await balance(conn, resolver.publicKey);
  const finalizeIx = buildFinalizeResolutionIx(
    pid,
    creator.publicKey,
    market,
    resolver.publicKey
  );
  sigs.finalize = await sendIx(conn, finalizeIx, [creator]);
  console.log(`finalize ${sigs.finalize}`);
  const resolverAfter = await balance(conn, resolver.publicKey);
  console.log(
    `  resolver bond returned: +${sol(resolverAfter - resolverBefore)} SOL (expect 0.050000)`
  );

  // 5. Claims. Pools: YES 0.4, NO 0.2, total 0.6; fee 2% = 0.012;
  // distributable 0.588. bettor1: 0.3/0.4*0.588=0.441; bettor2: 0.1/0.4*0.588=0.147.
  const b1Before = await balance(conn, bettor1.publicKey);
  sigs.claimBettor1 = await sendIx(conn, buildClaimIx(pid, bettor1.publicKey, market), [bettor1]);
  const b1After = await balance(conn, bettor1.publicKey);
  console.log(`claim bettor1 ${sigs.claimBettor1} delta +${sol(b1After - b1Before)} SOL (payout 0.441 + rent back - tx fee)`);

  const b2Before = await balance(conn, bettor2.publicKey);
  sigs.claimBettor2 = await sendIx(conn, buildClaimIx(pid, bettor2.publicKey, market), [bettor2]);
  const b2After = await balance(conn, bettor2.publicKey);
  console.log(`claim bettor2 ${sigs.claimBettor2} delta +${sol(b2After - b2Before)} SOL (payout 0.147 + rent back - tx fee)`);

  // 6. Creator fee.
  const cBefore = await balance(conn, creator.publicKey);
  sigs.claimFee = await sendIx(conn, buildClaimFeeIx(pid, creator.publicKey, market), [creator]);
  const cAfter = await balance(conn, creator.publicKey);
  console.log(`claimFee ${sigs.claimFee} delta +${sol(cAfter - cBefore)} SOL (fee 0.012 - tx fee)`);

  const finalMarket = parseMarket(
    (await conn.getAccountInfo(market, "confirmed"))!.data
  );
  console.log(
    `final market: status=${finalMarket.status} final=${finalMarket.finalOutcome} yes=${sol(finalMarket.yesPool)} no=${sol(finalMarket.noPool)} feeClaimed=${finalMarket.feeClaimed}`
  );
  console.log(`vault balance left: ${sol(await balance(conn, vault))} SOL (rounding dust only)`);

  console.log("\n=== E2E RESULTS (JSON) ===");
  console.log(
    JSON.stringify(
      {
        rpc: rpcUrl(),
        programId: pid.toBase58(),
        market: market.toBase58(),
        vault: vault.toBase58(),
        marketId: marketId.toString(),
        signatures: sigs,
      },
      null,
      2
    )
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
