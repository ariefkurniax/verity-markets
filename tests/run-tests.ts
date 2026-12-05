/**
 * Verity Markets integration tests against a local solana-test-validator
 * (RPC_URL override supported). Covers:
 *   1. happy path YES wins + proportional claim + creator fee
 *   2. double claim fails
 *   3. bet after close fails
 *   4. unauthorized propose fails
 *   5. dispute overturn bond distribution
 *   6. cancel refund
 *   7. zero winning pool refund
 * plus bonus guards (early propose/finalize, resolver self-dispute,
 * bet after cancel, double fee claim, bettor_count dedup).
 *
 * Prereqs: validator running, program deployed, PROGRAM_ID or
 * program/verity_markets-keypair.json present. Run: npm test
 */
import { createHash } from "node:crypto";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  buildArbitrateResolutionIx,
  buildCancelMarketIx,
  buildClaimFeeIx,
  buildClaimIx,
  buildCreateMarketIx,
  buildDisputeResolutionIx,
  buildFinalizeResolutionIx,
  buildPlaceBetIx,
  buildProposeResolutionIx,
  MarketStatus,
  parseMarket,
  parsePosition,
  positionPda,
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
  sendIxExpectFail,
  sol,
  transferSol,
  waitUntilChainTs,
} from "../scripts/common.js";

const conn = connect();
const pid = programId();
const roles = loadRoles();
const { creator, resolver, arbiter, bettor1, bettor2, disputer } = roles;
const stranger = Keypair.generate();

const BOND = 50_000_000; // 0.05 SOL
const TX_FEE = 5000;
let POSITION_RENT = 0;

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`  PASS ${name}${detail ? ` (${detail})` : ""}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ""}`);
  }
}

function approx(actual: number, expected: number, tol = 15_000): boolean {
  return Math.abs(actual - expected) <= tol;
}

async function getMarket(pk: PublicKey) {
  const info = await conn.getAccountInfo(pk, "confirmed");
  if (!info) throw new Error(`market ${pk.toBase58()} not found`);
  return parseMarket(info.data);
}

async function createMarket(
  marketId: bigint,
  closeTs: number,
  feeBps: number,
  question: string
): Promise<{ market: PublicKey; vault: PublicKey }> {
  const { ix, market, vault } = buildCreateMarketIx(pid, creator.publicKey, {
    marketId,
    closeTs: BigInt(closeTs),
    disputeSecs: 60n,
    creatorFeeBps: feeBps,
    bondAmount: BigInt(BOND),
    resolver: resolver.publicKey,
    arbiter: arbiter.publicKey,
    question,
    category: "Test",
  });
  await sendIx(conn, ix, [creator]);
  return { market, vault };
}

async function bet(
  bettor: Keypair,
  market: PublicKey,
  side: number,
  lamports: number
): Promise<void> {
  const { ix } = buildPlaceBetIx(pid, bettor.publicKey, market, side, BigInt(lamports));
  await sendIx(conn, ix, [bettor]);
}

async function propose(market: PublicKey, outcome: number): Promise<void> {
  const hash = new Uint8Array(
    createHash("sha256").update(`evidence-${market.toBase58()}-${outcome}`).digest()
  );
  const ix = buildProposeResolutionIx(
    pid,
    resolver.publicKey,
    market,
    outcome,
    hash,
    "https://example.com/evidence"
  );
  await sendIx(conn, ix, [resolver]);
}

/** Claim and return the bettor balance delta (payout + rent back - tx fee). */
async function claimDelta(bettor: Keypair, market: PublicKey): Promise<number> {
  const before = await balance(conn, bettor.publicKey);
  await sendIx(conn, buildClaimIx(pid, bettor.publicKey, market), [bettor]);
  const after = await balance(conn, bettor.publicKey);
  return after - before;
}

async function main(): Promise<void> {
  console.log(`RPC: ${rpcUrl()}`);
  console.log(`Program: ${pid.toBase58()}`);
  POSITION_RENT = await conn.getMinimumBalanceForRentExemption(90);
  console.log(`Position rent: ${POSITION_RENT} lamports`);

  // Fund roles: prefer faucet airdrop; fall back to deployer transfer
  // (local test-validator faucet can be unavailable; deployer is
  // genesis-funded via --mint in that setup).
  async function fund(kp: Keypair): Promise<void> {
    const need = 2 * LAMPORTS_PER_SOL;
    if ((await balance(conn, kp.publicKey)) >= need) return;
    // Funded deployer (local --mint genesis or pre-funded devnet):
    // transfer directly and skip the faucet.
    const deployerBal = await balance(conn, roles.deployer.publicKey);
    if (deployerBal >= need + 100_000_000) {
      await transferSol(conn, roles.deployer, kp.publicKey, need);
      return;
    }
    await ensureBalance(conn, kp, 2);
  }
  for (const kp of [creator, resolver, arbiter, bettor1, bettor2, disputer, stranger]) {
    await fund(kp);
  }

  const t0 = await chainNow(conn);
  // Devnet txs confirm slower than a local validator; give setup more room.
  const isLocal = rpcUrl().includes("127.0.0.1") || rpcUrl().includes("localhost");
  const closeSoon = t0 + (isLocal ? 25 : 100);
  const baseId = BigInt(t0) * 1000n + BigInt(Math.floor(Math.random() * 900));

  console.log("\n== Setup: create markets A-E and place bets ==");
  const A = await createMarket(baseId + 1n, closeSoon, 200, "Test A: YES wins?");
  const B = await createMarket(baseId + 2n, closeSoon, 100, "Test B: dispute overturn?");
  const C = await createMarket(baseId + 3n, closeSoon, 500, "Test C: zero winning pool?");
  const D = await createMarket(baseId + 4n, closeSoon, 0, "Test D: guards?");
  const E = await createMarket(baseId + 5n, t0 + 900, 200, "Test E: cancel refund?");

  // A: YES 0.3 (b1), NO 0.2 (b2), YES 0.1 (b2) -> total 0.6, YES pool 0.4
  await bet(bettor1, A.market, SIDE_YES, 300_000_000);
  await bet(bettor2, A.market, SIDE_NO, 200_000_000);
  await bet(bettor2, A.market, SIDE_YES, 100_000_000);
  // B: NO 0.2 (b1), YES 0.2 (b2)
  await bet(bettor1, B.market, SIDE_NO, 200_000_000);
  await bet(bettor2, B.market, SIDE_YES, 200_000_000);
  // C: only NO 0.25 (b1) -> YES winning pool will be 0
  await bet(bettor1, C.market, SIDE_NO, 250_000_000);
  // D: YES 0.1 (b1), NO 0.1 (b2)
  await bet(bettor1, D.market, SIDE_YES, 100_000_000);
  await bet(bettor2, D.market, SIDE_NO, 100_000_000);
  // E: YES 0.15 (b1), NO 0.05 (b2)
  await bet(bettor1, E.market, SIDE_YES, 150_000_000);
  await bet(bettor2, E.market, SIDE_NO, 50_000_000);

  const mA = await getMarket(A.market);
  check("A pools tracked", mA.yesPool === 400_000_000n && mA.noPool === 200_000_000n,
    `yes=${sol(mA.yesPool)} no=${sol(mA.noPool)}`);
  check("A bettor_count dedups repeat bettor", mA.bettorCount === 2, `count=${mA.bettorCount}`);
  const [posA2] = positionPda(pid, A.market, bettor2.publicKey);
  const posA2Info = await conn.getAccountInfo(posA2, "confirmed");
  const posA2Parsed = parsePosition(posA2Info!.data);
  check("A bettor2 position accumulates both sides",
    posA2Parsed.yesAmount === 100_000_000n && posA2Parsed.noAmount === 200_000_000n);

  console.log("\n== Bonus guard: propose before close fails ==");
  {
    const hash = new Uint8Array(createHash("sha256").update("early").digest());
    const ix = buildProposeResolutionIx(pid, resolver.publicKey, E.market, SIDE_YES, hash, "https://example.com/early");
    const errText = await sendIxExpectFail(conn, ix, [resolver]);
    check("propose before close fails (TooEarly 0xd)", errText.includes("0xd"), errText.slice(0, 120));
  }

  console.log("\n== Test 6: cancel refund ==");
  {
    const badCancel = buildCancelMarketIx(pid, stranger.publicKey, E.market);
    const errText = await sendIxExpectFail(conn, badCancel, [stranger]);
    check("cancel by non-creator fails (Unauthorized 0x3)", errText.includes("0x3"));

    const creatorBefore = await balance(conn, creator.publicKey);
    await sendIx(conn, buildCancelMarketIx(pid, creator.publicKey, E.market), [creator]);
    const creatorAfter = await balance(conn, creator.publicKey);
    check("creator bond returned on cancel",
      approx(creatorAfter - creatorBefore, BOND - TX_FEE),
      `delta=${sol(creatorAfter - creatorBefore)} SOL`);
    const mE = await getMarket(E.market);
    check("E status Cancelled", mE.status === MarketStatus.Cancelled);

    const { ix: betAfterCancel } = buildPlaceBetIx(pid, bettor1.publicKey, E.market, SIDE_YES, 10_000_000n);
    await sendIxExpectFail(conn, betAfterCancel, [bettor1]);
    check("bet after cancel fails", true);

    const d1 = await claimDelta(bettor1, E.market);
    check("E bettor1 full refund 0.15 SOL", approx(d1, 150_000_000 + POSITION_RENT - TX_FEE),
      `delta=${sol(d1)} SOL`);
    const d2 = await claimDelta(bettor2, E.market);
    check("E bettor2 full refund 0.05 SOL", approx(d2, 50_000_000 + POSITION_RENT - TX_FEE),
      `delta=${sol(d2)} SOL`);
    check("E vault drained", (await balance(conn, E.vault)) === 0);
  }

  console.log("\n== Wait for A-D close ==");
  await waitUntilChainTs(conn, closeSoon + 1, "market close");

  console.log("\n== Test 3: bet after close fails ==");
  {
    const { ix } = buildPlaceBetIx(pid, bettor1.publicKey, D.market, SIDE_YES, 10_000_000n);
    const errText = await sendIxExpectFail(conn, ix, [bettor1]);
    check("bet after close fails (BettingClosed 0x2)", errText.includes("0x2"), errText.slice(0, 120));
  }

  console.log("\n== Test 4: unauthorized propose fails ==");
  {
    const hash = new Uint8Array(createHash("sha256").update("unauth").digest());
    const ixStranger = buildProposeResolutionIx(pid, stranger.publicKey, D.market, SIDE_NO, hash, "https://example.com/x");
    const err1 = await sendIxExpectFail(conn, ixStranger, [stranger]);
    check("propose by stranger fails (Unauthorized 0x3)", err1.includes("0x3"));
    const ixCreator = buildProposeResolutionIx(pid, creator.publicKey, D.market, SIDE_NO, hash, "https://example.com/x");
    const err2 = await sendIxExpectFail(conn, ixCreator, [creator]);
    check("propose by creator (not resolver) fails (Unauthorized 0x3)", err2.includes("0x3"));
    const mD = await getMarket(D.market);
    check("D still Open after failed proposes", mD.status === MarketStatus.Open);
  }

  console.log("\n== Propose A=YES, B=YES, C=YES, D=NO ==");
  await propose(A.market, SIDE_YES);
  await propose(B.market, SIDE_YES);
  await propose(C.market, SIDE_YES);
  await propose(D.market, SIDE_NO);
  const mA2 = await getMarket(A.market);
  check("A status Proposed with outcome YES",
    mA2.status === MarketStatus.Proposed && mA2.proposedOutcome === SIDE_YES);
  check("A evidence URI stored", mA2.evidenceUri === "https://example.com/evidence");

  console.log("\n== Bonus guard: finalize during dispute window fails ==");
  {
    const ix = buildFinalizeResolutionIx(pid, creator.publicKey, A.market, resolver.publicKey);
    const errText = await sendIxExpectFail(conn, ix, [creator]);
    check("finalize too early fails (DisputeWindowOpen 0x6)", errText.includes("0x6"));
  }

  console.log("\n== Test 5: dispute overturn bond distribution ==");
  {
    const selfDispute = buildDisputeResolutionIx(pid, resolver.publicKey, B.market);
    const errText = await sendIxExpectFail(conn, selfDispute, [resolver]);
    check("resolver cannot dispute own proposal (Unauthorized 0x3)", errText.includes("0x3"));

    const disputerBefore = await balance(conn, disputer.publicKey);
    await sendIx(conn, buildDisputeResolutionIx(pid, disputer.publicKey, B.market), [disputer]);
    const mB = await getMarket(B.market);
    check("B status Disputed", mB.status === MarketStatus.Disputed);
    check("B disputer recorded", mB.disputer.equals(disputer.publicKey));
    check("B vault holds pools + both bonds",
      (await balance(conn, B.vault)) === 400_000_000 + 2 * BOND,
      `vault=${sol(await balance(conn, B.vault))} SOL`);

    const resolverBefore = await balance(conn, resolver.publicKey);
    const arbIx = buildArbitrateResolutionIx(
      pid, arbiter.publicKey, B.market, resolver.publicKey, disputer.publicKey, SIDE_NO
    );
    await sendIx(conn, arbIx, [arbiter]);
    const disputerAfter = await balance(conn, disputer.publicKey);
    const resolverAfter = await balance(conn, resolver.publicKey);
    // Disputer: -bond (dispute) -txfee +2*bond (won) = +bond - txfee
    check("overturn: disputer wins both bonds (+0.05 net of own bond)",
      approx(disputerAfter - disputerBefore, BOND - TX_FEE),
      `delta=${sol(disputerAfter - disputerBefore)} SOL`);
    check("overturn: resolver bond forfeited (no return)",
      resolverAfter === resolverBefore,
      `delta=${sol(resolverAfter - resolverBefore)} SOL`);
    const mB2 = await getMarket(B.market);
    check("B resolved NO after arbitration",
      mB2.status === MarketStatus.Resolved && mB2.finalOutcome === SIDE_NO);

    // Final NO: total 0.4, fee 1% = 0.004, distributable 0.396 -> b1 (NO 0.2/0.2) gets 0.396, b2 gets 0.
    const d1 = await claimDelta(bettor1, B.market);
    check("B NO winner payout 0.396 SOL", approx(d1, 396_000_000 + POSITION_RENT - TX_FEE),
      `delta=${sol(d1)} SOL`);
    const d2 = await claimDelta(bettor2, B.market);
    check("B YES loser payout 0 (rent back only)", approx(d2, POSITION_RENT - TX_FEE),
      `delta=${sol(d2)} SOL`);
    const cBefore = await balance(conn, creator.publicKey);
    await sendIx(conn, buildClaimFeeIx(pid, creator.publicKey, B.market), [creator]);
    const cAfter = await balance(conn, creator.publicKey);
    check("B creator fee 0.004 SOL", approx(cAfter - cBefore, 4_000_000 - TX_FEE),
      `delta=${sol(cAfter - cBefore)} SOL`);
    check("B vault drained", (await balance(conn, B.vault)) === 0);
  }

  console.log("\n== Wait for dispute windows (A, C, D) ==");
  const proposedTs = Number((await getMarket(A.market)).proposedTs);
  await waitUntilChainTs(conn, proposedTs + 61, "dispute window end");

  console.log("\n== Test 1: happy path YES wins + proportional claim + fee ==");
  {
    const resolverBefore = await balance(conn, resolver.publicKey);
    await sendIx(
      conn,
      buildFinalizeResolutionIx(pid, creator.publicKey, A.market, resolver.publicKey),
      [creator]
    );
    const resolverAfter = await balance(conn, resolver.publicKey);
    check("finalize returns resolver bond", approx(resolverAfter - resolverBefore, BOND),
      `delta=${sol(resolverAfter - resolverBefore)} SOL`);
    const mA3 = await getMarket(A.market);
    check("A resolved YES", mA3.status === MarketStatus.Resolved && mA3.finalOutcome === SIDE_YES);

    // total 0.6, fee 2% = 0.012, distributable 0.588, YES pool 0.4
    // b1: 0.3/0.4*0.588 = 0.441 ; b2: 0.1/0.4*0.588 = 0.147
    const d1 = await claimDelta(bettor1, A.market);
    check("A bettor1 proportional payout 0.441 SOL",
      approx(d1, 441_000_000 + POSITION_RENT - TX_FEE), `delta=${sol(d1)} SOL`);
    const d2 = await claimDelta(bettor2, A.market);
    check("A bettor2 proportional payout 0.147 SOL",
      approx(d2, 147_000_000 + POSITION_RENT - TX_FEE), `delta=${sol(d2)} SOL`);

    const [posA1] = positionPda(pid, A.market, bettor1.publicKey);
    const posInfo = await conn.getAccountInfo(posA1, "confirmed");
    check("A bettor1 position closed after claim",
      posInfo === null || posInfo.lamports === 0);

    const cBefore = await balance(conn, creator.publicKey);
    await sendIx(conn, buildClaimFeeIx(pid, creator.publicKey, A.market), [creator]);
    const cAfter = await balance(conn, creator.publicKey);
    check("A creator fee 0.012 SOL", approx(cAfter - cBefore, 12_000_000 - TX_FEE),
      `delta=${sol(cAfter - cBefore)} SOL`);
    check("A fee marked claimed", (await getMarket(A.market)).feeClaimed);
    check("A vault drained", (await balance(conn, A.vault)) === 0);
  }

  console.log("\n== Test 2: double claim fails ==");
  {
    const errText = await sendIxExpectFail(conn, buildClaimIx(pid, bettor1.publicKey, A.market), [bettor1]);
    check("second claim fails (position closed)", errText.length > 0, errText.slice(0, 120));
    const errFee = await sendIxExpectFail(conn, buildClaimFeeIx(pid, creator.publicKey, A.market), [creator]);
    check("second fee claim fails (FeeAlreadyClaimed 0xb)", errFee.includes("0xb"));
  }

  console.log("\n== Test 7: zero winning pool refund ==");
  {
    await sendIx(
      conn,
      buildFinalizeResolutionIx(pid, creator.publicKey, C.market, resolver.publicKey),
      [creator]
    );
    const mC = await getMarket(C.market);
    check("C resolved YES with empty YES pool",
      mC.status === MarketStatus.Resolved && mC.finalOutcome === SIDE_YES && mC.yesPool === 0n);
    const d1 = await claimDelta(bettor1, C.market);
    check("C bettor1 full refund 0.25 SOL (no fee taken)",
      approx(d1, 250_000_000 + POSITION_RENT - TX_FEE), `delta=${sol(d1)} SOL`);
    const cBefore = await balance(conn, creator.publicKey);
    await sendIx(conn, buildClaimFeeIx(pid, creator.publicKey, C.market), [creator]);
    const cAfter = await balance(conn, creator.publicKey);
    check("C creator fee is 0 when winning pool empty",
      approx(cAfter - cBefore, -TX_FEE), `delta=${sol(cAfter - cBefore)} SOL`);
    check("C vault drained", (await balance(conn, C.vault)) === 0);
  }

  console.log("\n== D settlement: NO wins, zero fee ==");
  {
    await sendIx(
      conn,
      buildFinalizeResolutionIx(pid, creator.publicKey, D.market, resolver.publicKey),
      [creator]
    );
    const d1 = await claimDelta(bettor1, D.market);
    check("D YES loser payout 0 (rent back only)", approx(d1, POSITION_RENT - TX_FEE),
      `delta=${sol(d1)} SOL`);
    const d2 = await claimDelta(bettor2, D.market);
    check("D NO winner takes full pool 0.2 SOL (0% fee)",
      approx(d2, 200_000_000 + POSITION_RENT - TX_FEE), `delta=${sol(d2)} SOL`);
    check("D vault drained", (await balance(conn, D.vault)) === 0);
  }

  console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    console.log(`Failures: ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log("ALL TESTS PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
