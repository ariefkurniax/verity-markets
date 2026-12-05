/**
 * Shared helpers for Verity Markets scripts/tests: keypair loading, RPC
 * connection, transaction sending, airdrops, chain time.
 */
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const KEYS_DIR = join(ROOT, ".keys");
export const PROGRAM_KEYPAIR_PATH = join(ROOT, "program", "verity_markets-keypair.json");

export const ROLE_NAMES = [
  "deployer",
  "creator",
  "resolver",
  "arbiter",
  "bettor1",
  "bettor2",
  "disputer",
] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export function rpcUrl(): string {
  return process.env.RPC_URL ?? "https://api.devnet.solana.com";
}

export function connect(url = rpcUrl()): Connection {
  return new Connection(url, "confirmed");
}

export function keypairPath(name: string): string {
  return join(KEYS_DIR, `${name}.json`);
}

export function loadKeypair(path: string): Keypair {
  const secret = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]);
  return Keypair.fromSecretKey(secret);
}

export function saveKeypair(path: string, kp: Keypair): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)));
}

export function loadOrCreateKeypair(name: string): Keypair {
  const path = keypairPath(name);
  if (existsSync(path)) return loadKeypair(path);
  const kp = Keypair.generate();
  saveKeypair(path, kp);
  return kp;
}

export function loadRoles(): Record<RoleName, Keypair> {
  const roles = {} as Record<RoleName, Keypair>;
  for (const name of ROLE_NAMES) roles[name] = loadOrCreateKeypair(name);
  return roles;
}

export function programId(): PublicKey {
  if (process.env.PROGRAM_ID) return new PublicKey(process.env.PROGRAM_ID);
  return loadKeypair(PROGRAM_KEYPAIR_PATH).publicKey;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Confirm by polling signature status (websocket subscriptions are unreliable
 * in this environment). Throws with program logs on failure. */
export async function confirmByPolling(
  conn: Connection,
  sig: string,
  timeoutMs = 90_000
): Promise<string> {
  const start = Date.now();
  for (;;) {
    const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    if (st) {
      if (st.err) {
        let logs = "";
        try {
          const tx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 });
          logs = tx?.meta?.logMessages?.join("\n") ?? "";
        } catch {}
        throw new Error(`tx ${sig} failed: ${JSON.stringify(st.err)}\n${logs}`);
      }
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return sig;
    }
    if (Date.now() - start > timeoutMs) throw new Error(`tx ${sig} confirmation timeout`);
    await sleep(1500);
  }
}

export async function sendTxPolling(
  conn: Connection,
  tx: Transaction,
  signers: Keypair[]
): Promise<string> {
  const bh = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  return confirmByPolling(conn, sig);
}

export async function sendIx(
  conn: Connection,
  ix: TransactionInstruction,
  signers: Keypair[]
): Promise<string> {
  const tx = new Transaction().add(ix);
  return sendTxPolling(conn, tx, signers);
}

export async function sendIxExpectFail(
  conn: Connection,
  ix: TransactionInstruction,
  signers: Keypair[]
): Promise<string> {
  try {
    const sig = await sendIx(conn, ix, signers);
    throw new Error(`expected transaction to fail but it succeeded: ${sig}`);
  } catch (e) {
    if (e instanceof SendTransactionError) {
      const logs = e.logs?.join("\n") ?? "";
      return `${e.message}\n${logs}`;
    }
    if (e instanceof Error && e.message.startsWith("expected transaction")) throw e;
    return e instanceof Error ? e.message : String(e);
  }
}

export async function airdrop(
  conn: Connection,
  to: PublicKey,
  sol: number,
  retries = 8
): Promise<void> {
  let lastErr: unknown;
  for (let i = 0; i < retries; i++) {
    try {
      const sig = await conn.requestAirdrop(to, Math.round(sol * LAMPORTS_PER_SOL));
      const bh = await conn.getLatestBlockhash("confirmed");
      await conn.confirmTransaction(
        { signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight },
        "confirmed"
      );
      return;
    } catch (e) {
      lastErr = e;
      await sleep(3000 + i * 2000);
    }
  }
  throw new Error(`airdrop to ${to.toBase58()} failed: ${String(lastErr)}`);
}

export async function ensureBalance(
  conn: Connection,
  kp: Keypair,
  minSol: number
): Promise<number> {
  let bal = await conn.getBalance(kp.publicKey, "confirmed");
  const need = Math.round(minSol * LAMPORTS_PER_SOL);
  if (bal >= need) return bal;
  // Devnet RPC faucet is closed on the public cluster endpoint; top up from
  // the deployer wallet instead (funded via an external devnet faucet).
  try {
    const deployer = loadKeypair(keypairPath("deployer"));
    const dBal = await conn.getBalance(deployer.publicKey, "confirmed");
    const topUp = need - bal;
    if (!deployer.publicKey.equals(kp.publicKey) && dBal > topUp + 10_000_000) {
      await transferSol(conn, deployer, kp.publicKey, topUp);
      return conn.getBalance(kp.publicKey, "confirmed");
    }
  } catch {
    // fall through to airdrop attempts
  }
  while (bal < need) {
    const chunk = Math.min(2, (need - bal) / LAMPORTS_PER_SOL + 0.1);
    await airdrop(conn, kp.publicKey, chunk);
    bal = await conn.getBalance(kp.publicKey, "confirmed");
  }
  return bal;
}

export async function transferSol(
  conn: Connection,
  from: Keypair,
  to: PublicKey,
  lamports: number
): Promise<string> {
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports })
  );
  return sendTxPolling(conn, tx, [from]);
}

/** Current chain time (unix seconds) from the latest block. */
export async function chainNow(conn: Connection): Promise<number> {
  const slot = await conn.getSlot("confirmed");
  const t = await conn.getBlockTime(slot);
  if (t === null) throw new Error("could not read block time");
  return t;
}

/** Poll chain time until it reaches `targetTs` (unix seconds). */
export async function waitUntilChainTs(
  conn: Connection,
  targetTs: number,
  label = ""
): Promise<void> {
  for (;;) {
    const now = await chainNow(conn);
    if (now >= targetTs) return;
    const remaining = targetTs - now;
    if (label) console.log(`  waiting ${remaining}s for ${label} (chain ${now} -> ${targetTs})`);
    await sleep(Math.min(5000, Math.max(500, remaining * 1000)));
  }
}

export async function balance(conn: Connection, pk: PublicKey): Promise<number> {
  return conn.getBalance(pk, "confirmed");
}

export function sol(lamports: number | bigint): string {
  return (Number(lamports) / LAMPORTS_PER_SOL).toFixed(6);
}
