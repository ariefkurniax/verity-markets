/**
 * Verity Markets — TypeScript client helpers (instruction encoders, account
 * parsers, PDA derivation, instruction builders).
 *
 * Dependency-light: only @solana/web3.js. Encoding matches the on-chain
 * program exactly (manual little-endian, see program/src/lib.rs and
 * hidden_files/build-spec.md).
 */
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const MARKET_DISCRIMINATOR = new TextEncoder().encode("VERITYM1");
export const POSITION_DISCRIMINATOR = new TextEncoder().encode("VERITYP1");

export const MARKET_LEN = 535;
export const POSITION_LEN = 90;

export const QUESTION_MAX = 128;
export const CATEGORY_MAX = 32;
export const EVIDENCE_URI_MAX = 128;

export const MAX_CREATOR_FEE_BPS = 500;
export const MIN_DISPUTE_SECS = 60;

export const SIDE_NO = 0;
export const SIDE_YES = 1;
export const OUTCOME_NONE = 255;

export enum MarketStatus {
  Open = 0,
  Proposed = 1,
  Disputed = 2,
  Resolved = 3,
  Cancelled = 4,
}

export const MARKET_STATUS_LABELS: Record<number, string> = {
  0: "Open",
  1: "Proposed",
  2: "Disputed",
  3: "Resolved",
  4: "Cancelled",
};

/** Program custom error codes (index = on-chain code). */
export const VERITY_ERRORS: Record<number, string> = {
  0: "InvalidInstruction",
  1: "InvalidArgument",
  2: "BettingClosed",
  3: "Unauthorized",
  4: "InvalidStatus",
  5: "DisputeWindowExpired",
  6: "DisputeWindowOpen",
  7: "AlreadyClaimed",
  8: "ArithmeticOverflow",
  9: "InvalidPda",
  10: "InvalidAccount",
  11: "FeeAlreadyClaimed",
  12: "ZeroAmount",
  13: "TooEarly",
  14: "MarketAlreadyExists",
};

// Market field offsets.
const M = {
  DISC: 0,
  CREATOR: 8,
  RESOLVER: 40,
  ARBITER: 72,
  MARKET_ID: 104,
  QUESTION_LEN: 112,
  QUESTION: 113,
  CATEGORY_LEN: 241,
  CATEGORY: 242,
  CLOSE_TS: 274,
  DISPUTE_SECS: 282,
  CREATED_TS: 290,
  YES_POOL: 298,
  NO_POOL: 306,
  BETTOR_COUNT: 314,
  STATUS: 318,
  PROPOSED_OUTCOME: 319,
  FINAL_OUTCOME: 320,
  PROPOSED_TS: 321,
  EVIDENCE_HASH: 329,
  EVIDENCE_URI_LEN: 361,
  EVIDENCE_URI: 362,
  BOND_AMOUNT: 490,
  DISPUTER: 498,
  CREATOR_FEE_BPS: 530,
  FEE_CLAIMED: 532,
  BUMP: 533,
  VAULT_BUMP: 534,
} as const;

// Position field offsets.
const P = {
  DISC: 0,
  MARKET: 8,
  BETTOR: 40,
  YES_AMOUNT: 72,
  NO_AMOUNT: 80,
  CLAIMED: 88,
  BUMP: 89,
} as const;

// ---------------------------------------------------------------------------
// PDA derivation
// ---------------------------------------------------------------------------

function u64Le(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

export function marketPda(
  programId: PublicKey,
  creator: PublicKey,
  marketId: bigint
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [new TextEncoder().encode("market"), creator.toBuffer(), u64Le(marketId)],
    programId
  );
}

export function vaultPda(
  programId: PublicKey,
  market: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [new TextEncoder().encode("vault"), market.toBuffer()],
    programId
  );
}

export function positionPda(
  programId: PublicKey,
  market: PublicKey,
  bettor: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [
      new TextEncoder().encode("position"),
      market.toBuffer(),
      bettor.toBuffer(),
    ],
    programId
  );
}

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

class Writer {
  private chunks: Uint8Array[] = [];
  u8(v: number): this {
    this.chunks.push(Uint8Array.of(v & 0xff));
    return this;
  }
  u16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    this.chunks.push(b);
    return this;
  }
  u64(v: bigint): this {
    this.chunks.push(u64Le(v));
    return this;
  }
  i64(v: bigint): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, v, true);
    this.chunks.push(b);
    return this;
  }
  pubkey(v: PublicKey): this {
    this.chunks.push(v.toBuffer());
    return this;
  }
  bytes(v: Uint8Array): this {
    this.chunks.push(v);
    return this;
  }
  lenPrefixed(v: Uint8Array, max: number): this {
    if (v.length > max) throw new Error(`value too long: ${v.length} > ${max}`);
    return this.u8(v.length).bytes(v);
  }
  build(): Uint8Array {
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Instruction encoders (first byte = tag)
// ---------------------------------------------------------------------------

export interface CreateMarketArgs {
  marketId: bigint;
  closeTs: bigint;
  disputeSecs: bigint;
  creatorFeeBps: number;
  bondAmount: bigint;
  resolver: PublicKey;
  arbiter: PublicKey;
  question: string;
  category: string;
}

export function encodeCreateMarket(args: CreateMarketArgs): Uint8Array {
  const enc = new TextEncoder();
  return new Writer()
    .u8(0)
    .u64(args.marketId)
    .i64(args.closeTs)
    .i64(args.disputeSecs)
    .u16(args.creatorFeeBps)
    .u64(args.bondAmount)
    .pubkey(args.resolver)
    .pubkey(args.arbiter)
    .lenPrefixed(enc.encode(args.question), QUESTION_MAX)
    .lenPrefixed(enc.encode(args.category), CATEGORY_MAX)
    .build();
}

export function encodePlaceBet(side: number, amount: bigint): Uint8Array {
  return new Writer().u8(1).u8(side).u64(amount).build();
}

export function encodeProposeResolution(
  outcome: number,
  evidenceHash: Uint8Array,
  evidenceUri: string
): Uint8Array {
  if (evidenceHash.length !== 32) throw new Error("evidenceHash must be 32 bytes");
  return new Writer()
    .u8(2)
    .u8(outcome)
    .bytes(evidenceHash)
    .lenPrefixed(new TextEncoder().encode(evidenceUri), EVIDENCE_URI_MAX)
    .build();
}

export function encodeDisputeResolution(): Uint8Array {
  return Uint8Array.of(3);
}

export function encodeFinalizeResolution(): Uint8Array {
  return Uint8Array.of(4);
}

export function encodeArbitrateResolution(outcome: number): Uint8Array {
  return new Writer().u8(5).u8(outcome).build();
}

export function encodeClaim(): Uint8Array {
  return Uint8Array.of(6);
}

export function encodeClaimFee(): Uint8Array {
  return Uint8Array.of(7);
}

export function encodeCancelMarket(): Uint8Array {
  return Uint8Array.of(8);
}

// ---------------------------------------------------------------------------
// Instruction builders
// ---------------------------------------------------------------------------

export function buildCreateMarketIx(
  programId: PublicKey,
  creator: PublicKey,
  args: CreateMarketArgs
): { ix: TransactionInstruction; market: PublicKey; vault: PublicKey } {
  const [market] = marketPda(programId, creator, args.marketId);
  const [vault] = vaultPda(programId, market);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeCreateMarket(args)),
  });
  return { ix, market, vault };
}

export function buildPlaceBetIx(
  programId: PublicKey,
  bettor: PublicKey,
  market: PublicKey,
  side: number,
  amount: bigint
): { ix: TransactionInstruction; vault: PublicKey; position: PublicKey } {
  const [vault] = vaultPda(programId, market);
  const [position] = positionPda(programId, market, bettor);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodePlaceBet(side, amount)),
  });
  return { ix, vault, position };
}

export function buildProposeResolutionIx(
  programId: PublicKey,
  resolver: PublicKey,
  market: PublicKey,
  outcome: number,
  evidenceHash: Uint8Array,
  evidenceUri: string
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
    ],
    data: Buffer.from(encodeProposeResolution(outcome, evidenceHash, evidenceUri)),
  });
}

export function buildDisputeResolutionIx(
  programId: PublicKey,
  disputer: PublicKey,
  market: PublicKey
): TransactionInstruction {
  const [vault] = vaultPda(programId, market);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: disputer, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeDisputeResolution()),
  });
}

export function buildFinalizeResolutionIx(
  programId: PublicKey,
  payer: PublicKey,
  market: PublicKey,
  resolver: PublicKey
): TransactionInstruction {
  const [vault] = vaultPda(programId, market);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: resolver, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeFinalizeResolution()),
  });
}

export function buildArbitrateResolutionIx(
  programId: PublicKey,
  arbiter: PublicKey,
  market: PublicKey,
  resolver: PublicKey,
  disputer: PublicKey,
  outcome: number
): TransactionInstruction {
  const [vault] = vaultPda(programId, market);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: arbiter, isSigner: true, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: resolver, isSigner: false, isWritable: true },
      { pubkey: disputer, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeArbitrateResolution(outcome)),
  });
}

export function buildClaimIx(
  programId: PublicKey,
  bettor: PublicKey,
  market: PublicKey
): TransactionInstruction {
  const [vault] = vaultPda(programId, market);
  const [position] = positionPda(programId, market, bettor);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeClaim()),
  });
}

export function buildClaimFeeIx(
  programId: PublicKey,
  creator: PublicKey,
  market: PublicKey
): TransactionInstruction {
  const [vault] = vaultPda(programId, market);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeClaimFee()),
  });
}

export function buildCancelMarketIx(
  programId: PublicKey,
  creator: PublicKey,
  market: PublicKey
): TransactionInstruction {
  const [vault] = vaultPda(programId, market);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(encodeCancelMarket()),
  });
}

// ---------------------------------------------------------------------------
// Account parsers
// ---------------------------------------------------------------------------

export interface MarketAccount {
  creator: PublicKey;
  resolver: PublicKey;
  arbiter: PublicKey;
  marketId: bigint;
  question: string;
  category: string;
  closeTs: bigint;
  disputeSecs: bigint;
  createdTs: bigint;
  yesPool: bigint;
  noPool: bigint;
  bettorCount: number;
  status: MarketStatus;
  proposedOutcome: number;
  finalOutcome: number;
  proposedTs: bigint;
  evidenceHash: Uint8Array;
  evidenceUri: string;
  bondAmount: bigint;
  disputer: PublicKey;
  creatorFeeBps: number;
  feeClaimed: boolean;
  bump: number;
  vaultBump: number;
}

export interface PositionAccount {
  market: PublicKey;
  bettor: PublicKey;
  yesAmount: bigint;
  noAmount: bigint;
  claimed: boolean;
  bump: number;
}

function viewOf(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function checkDiscriminator(data: Uint8Array, expected: Uint8Array): void {
  if (data.length < 8) throw new Error("account data too short");
  for (let i = 0; i < 8; i++) {
    if (data[i] !== expected[i]) throw new Error("bad discriminator");
  }
}

export function parseMarket(data: Uint8Array): MarketAccount {
  if (data.length !== MARKET_LEN) throw new Error(`bad market length ${data.length}`);
  checkDiscriminator(data, MARKET_DISCRIMINATOR);
  const v = viewOf(data);
  const dec = new TextDecoder();
  const qlen = data[M.QUESTION_LEN];
  const clen = data[M.CATEGORY_LEN];
  const elen = data[M.EVIDENCE_URI_LEN];
  return {
    creator: new PublicKey(data.slice(M.CREATOR, M.CREATOR + 32)),
    resolver: new PublicKey(data.slice(M.RESOLVER, M.RESOLVER + 32)),
    arbiter: new PublicKey(data.slice(M.ARBITER, M.ARBITER + 32)),
    marketId: v.getBigUint64(M.MARKET_ID, true),
    question: dec.decode(data.slice(M.QUESTION, M.QUESTION + qlen)),
    category: dec.decode(data.slice(M.CATEGORY, M.CATEGORY + clen)),
    closeTs: v.getBigInt64(M.CLOSE_TS, true),
    disputeSecs: v.getBigInt64(M.DISPUTE_SECS, true),
    createdTs: v.getBigInt64(M.CREATED_TS, true),
    yesPool: v.getBigUint64(M.YES_POOL, true),
    noPool: v.getBigUint64(M.NO_POOL, true),
    bettorCount: v.getUint32(M.BETTOR_COUNT, true),
    status: data[M.STATUS] as MarketStatus,
    proposedOutcome: data[M.PROPOSED_OUTCOME],
    finalOutcome: data[M.FINAL_OUTCOME],
    proposedTs: v.getBigInt64(M.PROPOSED_TS, true),
    evidenceHash: data.slice(M.EVIDENCE_HASH, M.EVIDENCE_HASH + 32),
    evidenceUri: dec.decode(data.slice(M.EVIDENCE_URI, M.EVIDENCE_URI + elen)),
    bondAmount: v.getBigUint64(M.BOND_AMOUNT, true),
    disputer: new PublicKey(data.slice(M.DISPUTER, M.DISPUTER + 32)),
    creatorFeeBps: v.getUint16(M.CREATOR_FEE_BPS, true),
    feeClaimed: data[M.FEE_CLAIMED] !== 0,
    bump: data[M.BUMP],
    vaultBump: data[M.VAULT_BUMP],
  };
}

export function parsePosition(data: Uint8Array): PositionAccount {
  if (data.length !== POSITION_LEN) throw new Error(`bad position length ${data.length}`);
  checkDiscriminator(data, POSITION_DISCRIMINATOR);
  const v = viewOf(data);
  return {
    market: new PublicKey(data.slice(P.MARKET, P.MARKET + 32)),
    bettor: new PublicKey(data.slice(P.BETTOR, P.BETTOR + 32)),
    yesAmount: v.getBigUint64(P.YES_AMOUNT, true),
    noAmount: v.getBigUint64(P.NO_AMOUNT, true),
    claimed: data[P.CLAIMED] !== 0,
    bump: data[P.BUMP],
  };
}

/** Implied YES probability in [0, 1] from pool sizes; 0.5 when empty. */
export function impliedYesProbability(m: MarketAccount): number {
  const total = m.yesPool + m.noPool;
  if (total === 0n) return 0.5;
  return Number(m.yesPool) / Number(total);
}

/** Creator fee in lamports for a resolved market (0 if winning pool empty). */
export function creatorFeeLamports(m: MarketAccount): bigint {
  const winning = m.finalOutcome === SIDE_YES ? m.yesPool : m.noPool;
  if (winning === 0n) return 0n;
  return ((m.yesPool + m.noPool) * BigInt(m.creatorFeeBps)) / 10000n;
}

/** Expected claim payout in lamports for a position on a settled market. */
export function expectedPayout(m: MarketAccount, p: PositionAccount): bigint {
  const stake = p.yesAmount + p.noAmount;
  if (m.status === MarketStatus.Cancelled) return stake;
  if (m.status !== MarketStatus.Resolved) return 0n;
  const winning = m.finalOutcome === SIDE_YES ? m.yesPool : m.noPool;
  if (winning === 0n) return stake;
  const winAmount = m.finalOutcome === SIDE_YES ? p.yesAmount : p.noAmount;
  if (winAmount === 0n) return 0n;
  const distributable = m.yesPool + m.noPool - creatorFeeLamports(m);
  return (winAmount * distributable) / winning;
}
