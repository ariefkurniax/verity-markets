/**
 * Dispute-path demo on devnet: resolver proposes the wrong outcome, a
 * disputer posts bond, the arbiter overturns, bonds redistribute, winner
 * claims. Records all signatures as JSON.
 */
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createHash } from "node:crypto";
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
} from "./common.ts";
import {
  SIDE_NO,
  SIDE_YES,
  buildArbitrateResolutionIx,
  buildClaimFeeIx,
  buildClaimIx,
  buildCreateMarketIx,
  buildDisputeResolutionIx,
  buildPlaceBetIx,
  buildProposeResolutionIx,
  marketPda,
  parseMarket,
  vaultPda,
} from "../program/verity.ts";

async function main() {
  const conn = connect();
  const pid = programId();
  const { creator, resolver, arbiter, bettor1, bettor2, disputer } = loadRoles();
  console.log(`RPC: ${rpcUrl()}\nProgram: ${pid.toBase58()}`);
  await ensureBalance(conn, creator, 0.5);
  await ensureBalance(conn, bettor1, 0.5);
  await ensureBalance(conn, bettor2, 0.5);
  await ensureBalance(conn, disputer, 0.2);
  await ensureBalance(conn, resolver, 0.1);
  await ensureBalance(conn, arbiter, 0.1);

  const sigs: Record<string, string> = {};
  const now = await chainNow(conn);
  const marketId = BigInt(now) * 1000n + 99n;
  const [market] = marketPda(pid, creator.publicKey, marketId);
  const closeTs = now + 25;
  const evidenceUri = "https://example.com/match-result-report";
  const evidenceHash = createHash("sha256").update(evidenceUri).digest();

  const create = buildCreateMarketIx(pid, creator.publicKey, {
    marketId,
    closeTs: BigInt(closeTs),
    disputeSecs: 120n,
    creatorFeeBps: 200,
    bondAmount: BigInt(Math.round(0.05 * LAMPORTS_PER_SOL)),
    resolver: resolver.publicKey,
    arbiter: arbiter.publicKey,
    question: "Did Team A win the showmatch? (dispute demo)",
    category: "Esports",
  });
  sigs.createMarket = await sendIx(conn, create.ix, [creator]);
  console.log(`create ${sigs.createMarket}`);

  const bet1 = buildPlaceBetIx(pid, bettor1.publicKey, market, SIDE_YES, 200_000_000n);
  sigs.betYes = await sendIx(conn, bet1.ix, [bettor1]);
  console.log(`bet YES 0.2 ${sigs.betYes}`);
  const bet2 = buildPlaceBetIx(pid, bettor2.publicKey, market, SIDE_NO, 200_000_000n);
  sigs.betNo = await sendIx(conn, bet2.ix, [bettor2]);
  console.log(`bet NO 0.2 ${sigs.betNo}`);

  await waitUntilChainTs(conn, closeTs, "market close");
  const propose = buildProposeResolutionIx(pid, resolver.publicKey, market, SIDE_YES, evidenceHash, evidenceUri);
  sigs.proposeWrongYes = await sendIx(conn, propose, [resolver]);
  console.log(`propose YES (wrong) ${sigs.proposeWrongYes}`);

  const disputerBefore = await balance(conn, disputer.publicKey);
  const dispute = buildDisputeResolutionIx(pid, disputer.publicKey, market);
  sigs.dispute = await sendIx(conn, dispute, [disputer]);
  console.log(`dispute ${sigs.dispute}`);

  const arbitrate = buildArbitrateResolutionIx(pid, arbiter.publicKey, market, resolver.publicKey, disputer.publicKey, SIDE_NO);
  sigs.arbitrateNo = await sendIx(conn, arbitrate, [arbiter]);
  console.log(`arbitrate NO (overturn) ${sigs.arbitrateNo}`);
  const disputerAfter = await balance(conn, disputer.publicKey);
  console.log(`disputer delta: +${sol(disputerAfter - disputerBefore)} SOL (bond back + resolver bond - fees)`);

  const claim2 = buildClaimIx(pid, bettor2.publicKey, market);
  sigs.claimWinnerNo = await sendIx(conn, claim2, [bettor2]);
  console.log(`claim winner NO ${sigs.claimWinnerNo}`);
  const claim1 = buildClaimIx(pid, bettor1.publicKey, market);
  sigs.claimLoserYes = await sendIx(conn, claim1, [bettor1]);
  console.log(`claim loser YES (0 payout, rent back) ${sigs.claimLoserYes}`);
  const fee = buildClaimFeeIx(pid, creator.publicKey, market);
  sigs.claimFee = await sendIx(conn, fee, [creator]);
  console.log(`claimFee ${sigs.claimFee}`);

  const info = await conn.getAccountInfo(market);
  const m = parseMarket(info!.data);
  console.log(`final: status=${m.status} final=${m.finalOutcome} vault=${sol(await balance(conn, vaultPda(pid, market)[0]))} SOL`);
  console.log("\n=== DISPUTE DEMO RESULTS (JSON) ===");
  console.log(JSON.stringify({ programId: pid.toBase58(), market: market.toBase58(), marketId: marketId.toString(), signatures: sigs }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
