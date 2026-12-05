/**
 * Verity Markets integration tests against LiteSVM (in-process Solana VM
 * running the real compiled BPF program). Covers:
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
 * Why LiteSVM: this VM blocks UDP (solana-test-validator TPU can never
 * receive transactions) and io_uring (Agave 4.x validator panics), so a
 * local validator cannot run here. LiteSVM executes the same .so through
 * the real SVM runtime with clock warping. The same scenarios also run
 * against devnet via tests/run-tests.ts.
 *
 * Run: npm run test:litesvm
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction as KitInstruction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  FailedTransactionMetadata,
  LiteSVM,
  TransactionMetadata,
} from "litesvm";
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
import { loadRoles, programId, ROOT, sol } from "../scripts/common.js";

const pid = programId();
const pidAddr = address(pid.toBase58());
const BOND = 50_000_000;
const TX_FEE = 5000;
const T0 = 1_760_000_000; // fixed start time for deterministic warps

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

function approx(actual: number, expected: number, tol = 20_000): boolean {
  return Math.abs(actual - expected) <= tol;
}

// --- LiteSVM harness ---

const svm = new LiteSVM();
svm.addProgramFromFile(
  pidAddr,
  join(ROOT, "program", "target", "deploy", "verity_markets.so")
);

function setTime(ts: number): void {
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(ts);
  clock.slot += 100n;
  svm.setClock(clock);
  svm.expireBlockhash();
}
setTime(T0);

function toKitIx(ix: TransactionInstruction): KitInstruction {
  return {
    programAddress: address(ix.programId.toBase58()),
    accounts: ix.keys.map((k) => ({
      address: address(k.pubkey.toBase58()),
      role:
        k.isSigner && k.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : k.isSigner
            ? AccountRole.READONLY_SIGNER
            : k.isWritable
              ? AccountRole.WRITABLE
              : AccountRole.READONLY,
    })),
    data: new Uint8Array(ix.data),
  };
}

type SendResult = TransactionMetadata | FailedTransactionMetadata;

async function send(ix: TransactionInstruction, signer: KeyPairSigner): Promise<SendResult> {
  // Fresh blockhash per tx so identical instructions get unique signatures
  // (mirrors real-cluster behavior; otherwise LiteSVM reports duplicates).
  svm.expireBlockhash();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
    (m) => appendTransactionMessageInstruction(toKitIx(ix), m)
  );
  const signed = await signTransactionMessageWithSigners(message);
  return svm.sendTransaction(signed);
}

function failInfo(result: SendResult): { code: number | null; text: string } {
  if (!(result instanceof FailedTransactionMetadata)) return { code: null, text: "ok" };
  let code: number | null = null;
  let text = "";
  try {
    const err = result.err();
    text = err.toString();
    const inner = (err as { err?: () => unknown }).err?.() as
      | { code?: number }
      | undefined;
    if (inner && typeof inner.code === "number") code = inner.code;
  } catch {
    /* fall through to logs */
  }
  try {
    const logs = result.meta().logs().join("\n");
    text += `\n${logs}`;
    if (code === null) {
      const m = logs.match(/custom program error: 0x([0-9a-fA-F]+)/);
      if (m) code = parseInt(m[1], 16);
    }
  } catch {
    /* ignore */
  }
  return { code, text };
}

async function sendOk(ix: TransactionInstruction, signer: KeyPairSigner, what: string): Promise<void> {
  const result = await send(ix, signer);
  if (result instanceof FailedTransactionMetadata) {
    throw new Error(`${what} failed: ${failInfo(result).text.slice(0, 600)}`);
  }
}

async function sendExpectErr(
  ix: TransactionInstruction,
  signer: KeyPairSigner,
  expectedCode: number,
  what: string
): Promise<void> {
  const result = await send(ix, signer);
  const { code, text } = failInfo(result);
  check(
    `${what} fails with Custom(${expectedCode})`,
    result instanceof FailedTransactionMetadata && code === expectedCode,
    `got code=${code} ${text.slice(0, 140).replace(/\n/g, " ")}`
  );
}

function balance(pk: PublicKey): number {
  const b = svm.getBalance(address(pk.toBase58()));
  return b === null ? 0 : Number(b);
}

function getMarket(pk: PublicKey) {
  const acc = svm.getAccount(address(pk.toBase58()));
  if (!acc.exists) throw new Error(`market ${pk.toBase58()} missing`);
  return parseMarket(acc.data);
}

async function main(): Promise<void> {
  console.log(`Program: ${pid.toBase58()} (LiteSVM, in-process)`);
  const roles = loadRoles();
  const signers = {} as Record<string, KeyPairSigner>;
  for (const [name, kp] of Object.entries(roles)) {
    signers[name] = await createKeyPairSignerFromBytes(kp.secretKey);
    svm.airdrop(address(kp.publicKey.toBase58()), lamports(5_000_000_000n));
  }
  const strangerKp = Keypair.generate();
  const stranger = await createKeyPairSignerFromBytes(strangerKp.secretKey);
  svm.airdrop(address(strangerKp.publicKey.toBase58()), lamports(5_000_000_000n));

  const { creator, resolver, arbiter, bettor1, bettor2, disputer } = roles;
  const S = signers;
  const POSITION_RENT = Number(svm.minimumBalanceForRentExemption(90n));
  console.log(`Position rent: ${POSITION_RENT} lamports`);

  const closeSoon = T0 + 30;

  async function createMarket(marketId: bigint, closeTs: number, feeBps: number, question: string) {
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
    await sendOk(ix, S.creator, `create ${question}`);
    return { market, vault };
  }

  async function bet(bettor: Keypair, signer: KeyPairSigner, market: PublicKey, side: number, amount: number) {
    const { ix } = buildPlaceBetIx(pid, bettor.publicKey, market, side, BigInt(amount));
    await sendOk(ix, signer, "bet");
  }

  async function propose(market: PublicKey, outcome: number) {
    const hash = new Uint8Array(
      createHash("sha256").update(`evidence-${market.toBase58()}-${outcome}`).digest()
    );
    const ix = buildProposeResolutionIx(pid, resolver.publicKey, market, outcome, hash, "https://example.com/evidence");
    await sendOk(ix, S.resolver, "propose");
  }

  async function claimPayout(bettor: Keypair, signer: KeyPairSigner, market: PublicKey): Promise<number> {
    const [pos] = positionPda(pid, market, bettor.publicKey);
    const rent = balance(pos);
    const before = balance(bettor.publicKey);
    await sendOk(buildClaimIx(pid, bettor.publicKey, market), signer, "claim");
    return balance(bettor.publicKey) - before - rent; // payout - tx fee
  }

  console.log("\n== Setup: create markets A-E and place bets ==");
  const A = await createMarket(1n, closeSoon, 200, "Test A: YES wins?");
  const B = await createMarket(2n, closeSoon, 100, "Test B: dispute overturn?");
  const C = await createMarket(3n, closeSoon, 500, "Test C: zero winning pool?");
  const D = await createMarket(4n, closeSoon, 0, "Test D: guards?");
  const E = await createMarket(5n, T0 + 3600, 200, "Test E: cancel refund?");

  await bet(bettor1, S.bettor1, A.market, SIDE_YES, 300_000_000);
  await bet(bettor2, S.bettor2, A.market, SIDE_NO, 200_000_000);
  await bet(bettor2, S.bettor2, A.market, SIDE_YES, 100_000_000);
  await bet(bettor1, S.bettor1, B.market, SIDE_NO, 200_000_000);
  await bet(bettor2, S.bettor2, B.market, SIDE_YES, 200_000_000);
  await bet(bettor1, S.bettor1, C.market, SIDE_NO, 250_000_000);
  await bet(bettor1, S.bettor1, D.market, SIDE_YES, 100_000_000);
  await bet(bettor2, S.bettor2, D.market, SIDE_NO, 100_000_000);
  await bet(bettor1, S.bettor1, E.market, SIDE_YES, 150_000_000);
  await bet(bettor2, S.bettor2, E.market, SIDE_NO, 50_000_000);

  const mA = getMarket(A.market);
  check("A pools tracked", mA.yesPool === 400_000_000n && mA.noPool === 200_000_000n,
    `yes=${sol(mA.yesPool)} no=${sol(mA.noPool)}`);
  check("A bettor_count dedups repeat bettor", mA.bettorCount === 2, `count=${mA.bettorCount}`);
  const [posA2] = positionPda(pid, A.market, bettor2.publicKey);
  const posA2Acc = svm.getAccount(address(posA2.toBase58()));
  const posA2Parsed = parsePosition(posA2Acc.exists ? posA2Acc.data : new Uint8Array());
  check("A bettor2 position accumulates both sides",
    posA2Parsed.yesAmount === 100_000_000n && posA2Parsed.noAmount === 200_000_000n);
  check("A vault holds bond + pools", balance(A.vault) === BOND + 600_000_000,
    `vault=${sol(balance(A.vault))} SOL`);

  console.log("\n== Bonus guard: propose before close fails ==");
  {
    const hash = new Uint8Array(createHash("sha256").update("early").digest());
    const ix = buildProposeResolutionIx(pid, resolver.publicKey, E.market, SIDE_YES, hash, "https://example.com/early");
    await sendExpectErr(ix, S.resolver, 13, "propose before close (TooEarly)");
  }

  console.log("\n== Test 6: cancel refund ==");
  {
    await sendExpectErr(buildCancelMarketIx(pid, strangerKp.publicKey, E.market), stranger, 3,
      "cancel by non-creator (Unauthorized)");
    const creatorBefore = balance(creator.publicKey);
    await sendOk(buildCancelMarketIx(pid, creator.publicKey, E.market), S.creator, "cancel E");
    check("creator bond returned on cancel",
      approx(balance(creator.publicKey) - creatorBefore, BOND - TX_FEE),
      `delta=${sol(balance(creator.publicKey) - creatorBefore)} SOL`);
    check("E status Cancelled", getMarket(E.market).status === MarketStatus.Cancelled);
    const { ix } = buildPlaceBetIx(pid, bettor1.publicKey, E.market, SIDE_YES, 10_000_000n);
    await sendExpectErr(ix, S.bettor1, 4, "bet after cancel (InvalidStatus)");
    check("E bettor1 full refund 0.15 SOL",
      approx(await claimPayout(bettor1, S.bettor1, E.market), 150_000_000 - TX_FEE));
    check("E bettor2 full refund 0.05 SOL",
      approx(await claimPayout(bettor2, S.bettor2, E.market), 50_000_000 - TX_FEE));
    check("E vault drained", balance(E.vault) === 0);
  }

  console.log("\n== Warp past A-D close ==");
  setTime(closeSoon + 1);

  console.log("\n== Test 3: bet after close fails ==");
  {
    const { ix } = buildPlaceBetIx(pid, bettor1.publicKey, D.market, SIDE_YES, 10_000_000n);
    await sendExpectErr(ix, S.bettor1, 2, "bet after close (BettingClosed)");
  }

  console.log("\n== Test 4: unauthorized propose fails ==");
  {
    const hash = new Uint8Array(createHash("sha256").update("unauth").digest());
    await sendExpectErr(
      buildProposeResolutionIx(pid, strangerKp.publicKey, D.market, SIDE_NO, hash, "https://example.com/x"),
      stranger, 3, "propose by stranger (Unauthorized)");
    await sendExpectErr(
      buildProposeResolutionIx(pid, creator.publicKey, D.market, SIDE_NO, hash, "https://example.com/x"),
      S.creator, 3, "propose by creator, not resolver (Unauthorized)");
    check("D still Open after failed proposes", getMarket(D.market).status === MarketStatus.Open);
  }

  console.log("\n== Propose A=YES, B=YES, C=YES, D=NO ==");
  await propose(A.market, SIDE_YES);
  await propose(B.market, SIDE_YES);
  await propose(C.market, SIDE_YES);
  await propose(D.market, SIDE_NO);
  const mA2 = getMarket(A.market);
  check("A status Proposed with outcome YES",
    mA2.status === MarketStatus.Proposed && mA2.proposedOutcome === SIDE_YES);
  check("A evidence URI stored", mA2.evidenceUri === "https://example.com/evidence");
  const proposedTs = Number(mA2.proposedTs);

  console.log("\n== Bonus guard: finalize during dispute window fails ==");
  await sendExpectErr(
    buildFinalizeResolutionIx(pid, creator.publicKey, A.market, resolver.publicKey),
    S.creator, 6, "finalize too early (DisputeWindowOpen)");

  console.log("\n== Test 5: dispute overturn bond distribution ==");
  {
    await sendExpectErr(buildDisputeResolutionIx(pid, resolver.publicKey, B.market), S.resolver, 3,
      "resolver disputes own proposal (Unauthorized)");
    const disputerBefore = balance(disputer.publicKey);
    await sendOk(buildDisputeResolutionIx(pid, disputer.publicKey, B.market), S.disputer, "dispute B");
    const mB = getMarket(B.market);
    check("B status Disputed", mB.status === MarketStatus.Disputed);
    check("B disputer recorded", mB.disputer.equals(disputer.publicKey));
    check("B vault holds pools + both bonds", balance(B.vault) === 400_000_000 + 2 * BOND,
      `vault=${sol(balance(B.vault))} SOL`);
    const resolverBefore = balance(resolver.publicKey);
    await sendOk(
      buildArbitrateResolutionIx(pid, arbiter.publicKey, B.market, resolver.publicKey, disputer.publicKey, SIDE_NO),
      S.arbiter, "arbitrate B");
    check("overturn: disputer wins both bonds (+0.05 net of own bond)",
      approx(balance(disputer.publicKey) - disputerBefore, BOND - TX_FEE),
      `delta=${sol(balance(disputer.publicKey) - disputerBefore)} SOL`);
    check("overturn: resolver bond forfeited (no return)",
      balance(resolver.publicKey) === resolverBefore);
    const mB2 = getMarket(B.market);
    check("B resolved NO after arbitration",
      mB2.status === MarketStatus.Resolved && mB2.finalOutcome === SIDE_NO);
    check("B NO winner payout 0.396 SOL",
      approx(await claimPayout(bettor1, S.bettor1, B.market), 396_000_000 - TX_FEE));
    check("B YES loser payout 0",
      approx(await claimPayout(bettor2, S.bettor2, B.market), -TX_FEE));
    const cBefore = balance(creator.publicKey);
    await sendOk(buildClaimFeeIx(pid, creator.publicKey, B.market), S.creator, "claim fee B");
    check("B creator fee 0.004 SOL",
      approx(balance(creator.publicKey) - cBefore, 4_000_000 - TX_FEE));
    check("B vault drained", balance(B.vault) === 0);
  }

  console.log("\n== Warp past dispute windows ==");
  setTime(proposedTs + 61);

  console.log("\n== Test 1: happy path YES wins + proportional claim + fee ==");
  {
    const resolverBefore = balance(resolver.publicKey);
    await sendOk(buildFinalizeResolutionIx(pid, creator.publicKey, A.market, resolver.publicKey), S.creator, "finalize A");
    check("finalize returns resolver bond",
      approx(balance(resolver.publicKey) - resolverBefore, BOND),
      `delta=${sol(balance(resolver.publicKey) - resolverBefore)} SOL`);
    const mA3 = getMarket(A.market);
    check("A resolved YES", mA3.status === MarketStatus.Resolved && mA3.finalOutcome === SIDE_YES);
    check("A bettor1 proportional payout 0.441 SOL",
      approx(await claimPayout(bettor1, S.bettor1, A.market), 441_000_000 - TX_FEE));
    check("A bettor2 proportional payout 0.147 SOL",
      approx(await claimPayout(bettor2, S.bettor2, A.market), 147_000_000 - TX_FEE));
    const [posA1] = positionPda(pid, A.market, bettor1.publicKey);
    const posAcc = svm.getAccount(address(posA1.toBase58()));
    check("A bettor1 position closed after claim",
      !posAcc.exists || Number(posAcc.lamports) === 0);
    const cBefore = balance(creator.publicKey);
    await sendOk(buildClaimFeeIx(pid, creator.publicKey, A.market), S.creator, "claim fee A");
    check("A creator fee 0.012 SOL",
      approx(balance(creator.publicKey) - cBefore, 12_000_000 - TX_FEE));
    check("A fee marked claimed", getMarket(A.market).feeClaimed);
    check("A vault drained", balance(A.vault) === 0);
  }

  console.log("\n== Test 2: double claim fails ==");
  {
    await sendExpectErr(buildClaimIx(pid, bettor1.publicKey, A.market), S.bettor1, 10,
      "second claim (InvalidAccount, position closed)");
    await sendExpectErr(buildClaimFeeIx(pid, creator.publicKey, A.market), S.creator, 11,
      "second fee claim (FeeAlreadyClaimed)");
  }

  console.log("\n== Test 7: zero winning pool refund ==");
  {
    await sendOk(buildFinalizeResolutionIx(pid, creator.publicKey, C.market, resolver.publicKey), S.creator, "finalize C");
    const mC = getMarket(C.market);
    check("C resolved YES with empty YES pool",
      mC.status === MarketStatus.Resolved && mC.finalOutcome === SIDE_YES && mC.yesPool === 0n);
    check("C bettor1 full refund 0.25 SOL (no fee taken)",
      approx(await claimPayout(bettor1, S.bettor1, C.market), 250_000_000 - TX_FEE));
    const cBefore = balance(creator.publicKey);
    await sendOk(buildClaimFeeIx(pid, creator.publicKey, C.market), S.creator, "claim fee C");
    check("C creator fee is 0 when winning pool empty",
      approx(balance(creator.publicKey) - cBefore, -TX_FEE));
    check("C vault drained", balance(C.vault) === 0);
  }

  console.log("\n== D settlement: NO wins, zero fee ==");
  {
    await sendOk(buildFinalizeResolutionIx(pid, creator.publicKey, D.market, resolver.publicKey), S.creator, "finalize D");
    check("D YES loser payout 0",
      approx(await claimPayout(bettor1, S.bettor1, D.market), -TX_FEE));
    check("D NO winner takes full pool 0.2 SOL (0% fee)",
      approx(await claimPayout(bettor2, S.bettor2, D.market), 200_000_000 - TX_FEE));
    check("D vault drained", balance(D.vault) === 0);
  }

  console.log("\n== Bonus: dispute after window + invalid inputs ==");
  {
    // Fresh market F: dispute after window must fail; invalid create args fail.
    const now = Number(svm.getClock().unixTimestamp);
    const F = await createMarket(6n, now + 10, 100, "Test F: late dispute?");
    await bet(bettor1, S.bettor1, F.market, SIDE_YES, 100_000_000);
    setTime(now + 11);
    await propose(F.market, SIDE_YES);
    const pTs = Number(getMarket(F.market).proposedTs);
    setTime(pTs + 61);
    await sendExpectErr(buildDisputeResolutionIx(pid, disputer.publicKey, F.market), S.disputer, 5,
      "dispute after window (DisputeWindowExpired)");
    // finalize still works after failed late dispute
    await sendOk(buildFinalizeResolutionIx(pid, creator.publicKey, F.market, resolver.publicKey), S.creator, "finalize F");
    check("F resolved YES after late-dispute rejection",
      getMarket(F.market).status === MarketStatus.Resolved);

    // Invalid create: fee > 500
    const bad = buildCreateMarketIx(pid, creator.publicKey, {
      marketId: 99n,
      closeTs: BigInt(now + 3600),
      disputeSecs: 60n,
      creatorFeeBps: 501,
      bondAmount: BigInt(BOND),
      resolver: resolver.publicKey,
      arbiter: arbiter.publicKey,
      question: "bad fee?",
      category: "Test",
    });
    await sendExpectErr(bad.ix, S.creator, 1, "create with fee 501 bps (InvalidArgument)");
    // Zero-amount bet
    const G = await createMarket(7n, now + 3600, 100, "Test G: zero bet?");
    const { ix: zeroBet } = buildPlaceBetIx(pid, bettor1.publicKey, G.market, SIDE_YES, 0n);
    await sendExpectErr(zeroBet, S.bettor1, 12, "zero-amount bet (ZeroAmount)");
  }

  console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    console.log(`Failures: ${failures.join("; ")}`);
    process.exit(1);
  }
  console.log("ALL LITESVM TESTS PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
