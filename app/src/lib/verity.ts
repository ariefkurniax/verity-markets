import {
  Connection,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const RPC_URL: string =
  (import.meta.env.VITE_RPC_URL as string | undefined) ??
  'https://api.devnet.solana.com';

// Placeholder used until the program is deployed to devnet. Set VITE_PROGRAM_ID
// in app/.env (see .env.example) to point the UI at the real deployment.
const PLACEHOLDER_PROGRAM_ID = '11111111111111111111111111111111';

export const PROGRAM_ID = new PublicKey(
  (import.meta.env.VITE_PROGRAM_ID as string | undefined) ||
    PLACEHOLDER_PROGRAM_ID,
);

export const IS_PLACEHOLDER_PROGRAM = !(
  import.meta.env.VITE_PROGRAM_ID as string | undefined
);

export const connection = new Connection(RPC_URL, 'confirmed');

export const LAMPORTS_PER_SOL = 1_000_000_000;

// ---------------------------------------------------------------------------
// Explorer helpers
// ---------------------------------------------------------------------------

export const explorerTx = (sig: string) =>
  `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const explorerAddr = (addr: string) =>
  `https://explorer.solana.com/address/${addr}?cluster=devnet`;

// ---------------------------------------------------------------------------
// Account layouts (from build-spec.md — fixed size, little-endian)
// ---------------------------------------------------------------------------

export const MARKET_DISCRIMINATOR = 'VERITYM1';
export const POSITION_DISCRIMINATOR = 'VERITYP1';
export const MARKET_SIZE = 535;
export const POSITION_SIZE = 90;

export const Status = {
  Open: 0,
  Proposed: 1,
  Disputed: 2,
  Resolved: 3,
  Cancelled: 4,
} as const;

export const STATUS_LABELS: Record<number, string> = {
  0: 'Open',
  1: 'Proposed',
  2: 'Disputed',
  3: 'Resolved',
  4: 'Cancelled',
};

export interface Market {
  pubkey: PublicKey;
  creator: PublicKey;
  resolver: PublicKey;
  arbiter: PublicKey;
  marketId: bigint;
  question: string;
  category: string;
  closeTs: number;
  disputeSecs: number;
  createdTs: number;
  yesPool: bigint;
  noPool: bigint;
  bettorCount: number;
  status: number;
  proposedOutcome: number; // 0 NO, 1 YES, 255 none
  finalOutcome: number; // 255 none
  proposedTs: number;
  evidenceHash: Uint8Array;
  evidenceUri: string;
  bondAmount: bigint;
  disputer: PublicKey;
  creatorFeeBps: number;
  feeClaimed: boolean;
  bump: number;
  vaultBump: number;
}

export interface Position {
  pubkey: PublicKey;
  market: PublicKey;
  bettor: PublicKey;
  yesAmount: bigint;
  noAmount: bigint;
  claimed: boolean;
  bump: number;
}

const dec = new TextDecoder();

function readPubkey(data: Uint8Array, offset: number): PublicKey {
  return new PublicKey(data.slice(offset, offset + 32));
}

function readFixedString(
  data: Uint8Array,
  lenOffset: number,
  bufOffset: number,
  maxLen: number,
): string {
  const len = Math.min(data[lenOffset], maxLen);
  return dec.decode(data.slice(bufOffset, bufOffset + len));
}

export function parseMarket(pubkey: PublicKey, raw: Uint8Array): Market | null {
  if (raw.length < MARKET_SIZE) return null;
  if (dec.decode(raw.slice(0, 8)) !== MARKET_DISCRIMINATOR) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return {
    pubkey,
    creator: readPubkey(raw, 8),
    resolver: readPubkey(raw, 40),
    arbiter: readPubkey(raw, 72),
    marketId: view.getBigUint64(104, true),
    question: readFixedString(raw, 112, 113, 128),
    category: readFixedString(raw, 241, 242, 32),
    closeTs: Number(view.getBigInt64(274, true)),
    disputeSecs: Number(view.getBigInt64(282, true)),
    createdTs: Number(view.getBigInt64(290, true)),
    yesPool: view.getBigUint64(298, true),
    noPool: view.getBigUint64(306, true),
    bettorCount: view.getUint32(314, true),
    status: raw[318],
    proposedOutcome: raw[319],
    finalOutcome: raw[320],
    proposedTs: Number(view.getBigInt64(321, true)),
    evidenceHash: raw.slice(329, 361),
    evidenceUri: readFixedString(raw, 361, 362, 128),
    bondAmount: view.getBigUint64(490, true),
    disputer: readPubkey(raw, 498),
    creatorFeeBps: view.getUint16(530, true),
    feeClaimed: raw[532] !== 0,
    bump: raw[533],
    vaultBump: raw[534],
  };
}

export function parsePosition(
  pubkey: PublicKey,
  raw: Uint8Array,
): Position | null {
  if (raw.length < POSITION_SIZE) return null;
  if (dec.decode(raw.slice(0, 8)) !== POSITION_DISCRIMINATOR) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return {
    pubkey,
    market: readPubkey(raw, 8),
    bettor: readPubkey(raw, 40),
    yesAmount: view.getBigUint64(72, true),
    noAmount: view.getBigUint64(80, true),
    claimed: raw[88] !== 0,
    bump: raw[89],
  };
}

// ---------------------------------------------------------------------------
// PDAs
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

export function u64le(value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, value, true);
  return buf;
}

export function marketPda(creator: PublicKey, marketId: bigint): PublicKey {
  return PublicKey.findProgramAddressSync(
    [enc.encode('market'), creator.toBytes(), u64le(marketId)],
    PROGRAM_ID,
  )[0];
}

export function vaultPda(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [enc.encode('vault'), market.toBytes()],
    PROGRAM_ID,
  )[0];
}

export function positionPda(market: PublicKey, bettor: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [enc.encode('position'), market.toBytes(), bettor.toBytes()],
    PROGRAM_ID,
  )[0];
}

// ---------------------------------------------------------------------------
// Instruction encoding (first byte = tag, manual little-endian)
// ---------------------------------------------------------------------------

function concat(parts: Uint8Array[]): Buffer {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return Buffer.from(out);
}

const u8 = (v: number) => new Uint8Array([v & 0xff]);
const u16le = (v: number) => {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v, true);
  return b;
};
const i64le = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, v, true);
  return b;
};
const lenPrefixed = (s: string, max: number) => {
  const bytes = enc.encode(s).slice(0, max);
  return concat([u8(bytes.length), bytes]);
};

export interface CreateMarketArgs {
  creator: PublicKey;
  marketId: bigint;
  closeTs: number;
  disputeSecs: number;
  creatorFeeBps: number;
  bondLamports: bigint;
  resolver: PublicKey;
  arbiter: PublicKey;
  question: string;
  category: string;
}

export function createMarketIx(args: CreateMarketArgs): TransactionInstruction {
  const market = marketPda(args.creator, args.marketId);
  const vault = vaultPda(market);
  const data = concat([
    u8(0),
    u64le(args.marketId),
    i64le(BigInt(args.closeTs)),
    i64le(BigInt(args.disputeSecs)),
    u16le(args.creatorFeeBps),
    u64le(args.bondLamports),
    args.resolver.toBytes(),
    args.arbiter.toBytes(),
    lenPrefixed(args.question, 128),
    lenPrefixed(args.category, 32),
  ]);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: args.creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function placeBetIx(
  bettor: PublicKey,
  market: PublicKey,
  side: 0 | 1,
  amountLamports: bigint,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vaultPda(market), isSigner: false, isWritable: true },
      { pubkey: positionPda(market, bettor), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat([u8(1), u8(side), u64le(amountLamports)]),
  });
}

export function proposeResolutionIx(
  resolver: PublicKey,
  market: PublicKey,
  outcome: 0 | 1,
  evidenceHash: Uint8Array,
  evidenceUri: string,
): TransactionInstruction {
  const hash = new Uint8Array(32);
  hash.set(evidenceHash.slice(0, 32));
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: resolver, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
    ],
    data: concat([u8(2), u8(outcome), hash, lenPrefixed(evidenceUri, 128)]),
  });
}

export function disputeResolutionIx(
  disputer: PublicKey,
  market: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: disputer, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vaultPda(market), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat([u8(3)]),
  });
}

export function finalizeResolutionIx(
  payer: PublicKey,
  market: Market,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: market.pubkey, isSigner: false, isWritable: true },
      { pubkey: vaultPda(market.pubkey), isSigner: false, isWritable: true },
      { pubkey: market.resolver, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat([u8(4)]),
  });
}

export function arbitrateResolutionIx(
  arbiter: PublicKey,
  market: Market,
  outcome: 0 | 1,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: arbiter, isSigner: true, isWritable: true },
      { pubkey: market.pubkey, isSigner: false, isWritable: true },
      { pubkey: vaultPda(market.pubkey), isSigner: false, isWritable: true },
      { pubkey: market.resolver, isSigner: false, isWritable: true },
      { pubkey: market.disputer, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat([u8(5), u8(outcome)]),
  });
}

export function claimIx(
  bettor: PublicKey,
  market: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: bettor, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vaultPda(market), isSigner: false, isWritable: true },
      { pubkey: positionPda(market, bettor), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat([u8(6)]),
  });
}

export function claimFeeIx(
  creator: PublicKey,
  market: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vaultPda(market), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat([u8(7)]),
  });
}

export function cancelMarketIx(
  creator: PublicKey,
  market: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: creator, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vaultPda(market), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat([u8(8)]),
  });
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------

export async function fetchMarkets(): Promise<Market[]> {
  if (IS_PLACEHOLDER_PROGRAM) return [];
  const accounts = await connection.getProgramAccounts(PROGRAM_ID, {
    filters: [{ dataSize: MARKET_SIZE }],
  });
  const markets: Market[] = [];
  for (const { pubkey, account } of accounts) {
    const m = parseMarket(pubkey, new Uint8Array(account.data));
    if (m) markets.push(m);
  }
  markets.sort((a, b) => b.createdTs - a.createdTs);
  return markets;
}

export async function fetchPosition(
  market: PublicKey,
  bettor: PublicKey,
): Promise<Position | null> {
  const pda = positionPda(market, bettor);
  const info = await connection.getAccountInfo(pda);
  if (!info) return null;
  return parsePosition(pda, new Uint8Array(info.data));
}

export async function fetchWalletPositions(
  bettor: PublicKey,
): Promise<Position[]> {
  if (IS_PLACEHOLDER_PROGRAM) return [];
  const accounts = await connection.getProgramAccounts(PROGRAM_ID, {
    filters: [
      { dataSize: POSITION_SIZE },
      { memcmp: { offset: 40, bytes: bettor.toBase58() } },
    ],
  });
  const out: Position[] = [];
  for (const { pubkey, account } of accounts) {
    const p = parsePosition(pubkey, new Uint8Array(account.data));
    if (p) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Activity feed (recent program transactions + parsed logs)
// ---------------------------------------------------------------------------

export const IX_TAG_LABELS: Record<number, string> = {
  0: 'Create market',
  1: 'Place bet',
  2: 'Propose resolution',
  3: 'Dispute',
  4: 'Finalize',
  5: 'Arbitrate',
  6: 'Claim',
  7: 'Claim fee',
  8: 'Cancel market',
};

export interface ActivityItem {
  signature: string;
  blockTime: number | null;
  err: boolean;
  label: string;
  logLines: string[];
}

const B58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58DecodeFirstByte(s: string): number | null {
  // Instruction data is base58; the tag is the first byte. Decode fully
  // (payloads are short) and return byte 0.
  let num = 0n;
  for (const ch of s) {
    const idx = B58_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    num = num * 58n + BigInt(idx);
  }
  let leadingZeros = 0;
  while (leadingZeros < s.length && s[leadingZeros] === '1') leadingZeros++;
  if (leadingZeros > 0) return 0;
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num >>= 8n;
  }
  return bytes.length > 0 ? bytes[0] : null;
}

export async function fetchActivity(limit = 12): Promise<ActivityItem[]> {
  if (IS_PLACEHOLDER_PROGRAM) return [];
  const sigs = await connection.getSignaturesForAddress(PROGRAM_ID, {
    limit,
  });
  const items: ActivityItem[] = [];
  for (const s of sigs) {
    let label = 'Transaction';
    let logLines: string[] = [];
    try {
      const tx = await connection.getTransaction(s.signature, {
        maxSupportedTransactionVersion: 0,
      });
      if (tx) {
        const msg = tx.transaction.message;
        const keys =
          'accountKeys' in msg
            ? msg.accountKeys.map((k) => k.toBase58())
            : msg.getAccountKeys().staticAccountKeys.map((k) => k.toBase58());
        const ixs =
          'instructions' in msg ? msg.instructions : msg.compiledInstructions;
        for (const ix of ixs) {
          if (keys[ix.programIdIndex] === PROGRAM_ID.toBase58()) {
            const tag =
              typeof ix.data === 'string'
                ? base58DecodeFirstByte(ix.data)
                : ix.data.length > 0
                  ? ix.data[0]
                  : null;
            if (tag !== null && IX_TAG_LABELS[tag]) label = IX_TAG_LABELS[tag];
            break;
          }
        }
        logLines = (tx.meta?.logMessages ?? [])
          .filter((l) => l.startsWith('Program log:'))
          .map((l) => l.replace('Program log: ', ''))
          .slice(0, 3);
      }
    } catch {
      // Keep the signature row even if the tx body fails to load.
    }
    items.push({
      signature: s.signature,
      blockTime: s.blockTime ?? null,
      err: !!s.err,
      label,
      logLines,
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Payout math (parimutuel, mirrors program Claim logic)
// ---------------------------------------------------------------------------

export function totalPool(m: Market): bigint {
  return m.yesPool + m.noPool;
}

/** Implied YES probability 0..1 (50% when the pool is empty). */
export function impliedYes(m: Market): number {
  const t = totalPool(m);
  if (t === 0n) return 0.5;
  return Number(m.yesPool) / Number(t);
}

/** Estimated payout for a fresh bet, including the bet itself in the pool. */
export function previewPayout(
  m: Market,
  side: 0 | 1,
  amountLamports: bigint,
): bigint {
  const sidePool = (side === 1 ? m.yesPool : m.noPool) + amountLamports;
  const total = totalPool(m) + amountLamports;
  const fee = (total * BigInt(m.creatorFeeBps)) / 10000n;
  if (sidePool === 0n) return amountLamports;
  return (amountLamports * (total - fee)) / sidePool;
}

/** Exact claim amount for an existing position under current market state. */
export function claimableAmount(m: Market, p: Position): bigint {
  if (m.status === Status.Cancelled) return p.yesAmount + p.noAmount;
  if (m.status !== Status.Resolved) return 0n;
  const winningPool = m.finalOutcome === 1 ? m.yesPool : m.noPool;
  if (winningPool === 0n) return p.yesAmount + p.noAmount;
  const winAmount = m.finalOutcome === 1 ? p.yesAmount : p.noAmount;
  if (winAmount === 0n) return 0n;
  const total = totalPool(m);
  const fee = (total * BigInt(m.creatorFeeBps)) / 10000n;
  return (winAmount * (total - fee)) / winningPool;
}

export function claimableFee(m: Market): bigint {
  if (m.status !== Status.Resolved || m.feeClaimed) return 0n;
  const winningPool = m.finalOutcome === 1 ? m.yesPool : m.noPool;
  if (winningPool === 0n) return 0n;
  return (totalPool(m) * BigInt(m.creatorFeeBps)) / 10000n;
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

export async function sha256(text: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return new Uint8Array(digest);
}

export function shortAddr(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

export function lamportsToSol(lamports: bigint | number): string {
  const sol = Number(lamports) / LAMPORTS_PER_SOL;
  if (sol === 0) return '0';
  if (sol < 0.001) return sol.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return sol.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

export function solToLamports(sol: string): bigint | null {
  const n = Number(sol);
  if (!Number.isFinite(n) || n <= 0) return null;
  return BigInt(Math.round(n * LAMPORTS_PER_SOL));
}
