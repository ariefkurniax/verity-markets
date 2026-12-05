/**
 * Devnet funding helper.
 *
 * The devnet RPC faucet is closed (requestAirdrop returns 410 Gone), so
 * SOL must come from the web faucet: https://faucet.solana.com
 * (Cloudflare captcha; GitHub login raises limits).
 *
 * Flow:
 *   1. Claim devnet SOL to the DEPLOYER address via the web faucet
 *      (target >= 4.5 SOL total; 2 SOL per claim).
 *   2. Run this script: it distributes SOL from deployer to role wallets
 *      (deploy + tests + e2e + seed working capital, recycled by claims).
 *
 * Usage: npx tsx scripts/fund-devnet.ts
 */
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { balance, connect, loadRoles, sol, transferSol } from "./common.js";

/** Minimum working balances (SOL) per role for deploy+tests+e2e+seed. */
const TARGETS: Record<string, number> = {
  deployer: 1.7, // program deploy rent (~1.57) + fees
  creator: 0.5,
  resolver: 0.1,
  arbiter: 0.1,
  bettor1: 1.1,
  bettor2: 0.8,
  disputer: 0.15,
};

async function main(): Promise<void> {
  const conn = connect("https://api.devnet.solana.com");
  const roles = loadRoles();
  const deployer = roles.deployer;

  console.log("Current devnet balances:");
  const balances: Record<string, number> = {};
  for (const [name, kp] of Object.entries(roles)) {
    balances[name] = await balance(conn, kp.publicKey);
    console.log(
      `  ${name.padEnd(10)} ${kp.publicKey.toBase58()}  ${sol(balances[name])} SOL`
    );
  }

  const totalNeeded = Object.values(TARGETS).reduce((a, b) => a + b, 0);
  const totalHave =
    Object.values(balances).reduce((a, b) => a + b, 0) / LAMPORTS_PER_SOL;
  console.log(`\nTotal needed: ${totalNeeded.toFixed(2)} SOL, total have: ${totalHave.toFixed(3)} SOL`);

  if (totalHave < totalNeeded) {
    console.log(`
NOT ENOUGH DEVNET SOL. Claim more at https://faucet.solana.com
  Wallet address: ${deployer.publicKey.toBase58()}
  Amount: 2 SOL per claim (repeat until deployer holds >= ${totalNeeded.toFixed(1)} SOL total across wallets)
  Tip: GitHub login on the faucet raises daily limits.
Then re-run this script to distribute.`);
    process.exit(2);
  }

  for (const [name, targetSol] of Object.entries(TARGETS)) {
    if (name === "deployer") continue;
    const target = Math.round(targetSol * LAMPORTS_PER_SOL);
    const have = balances[name];
    if (have >= target) {
      console.log(`${name}: already funded (${sol(have)} SOL)`);
      continue;
    }
    const amount = target - have;
    const sig = await transferSol(
      conn,
      deployer,
      roles[name as keyof typeof roles].publicKey,
      amount
    );
    console.log(`${name}: +${sol(amount)} SOL (${sig})`);
  }

  const deployerAfter = await balance(conn, deployer.publicKey);
  console.log(`\nDeployer remaining: ${sol(deployerAfter)} SOL (deploy needs ~1.6)`);
  if (deployerAfter < 1_600_000_000) {
    console.log("WARNING: deployer may not cover deploy rent; claim 2 more SOL to deployer.");
    process.exit(2);
  }
  console.log("FUNDING READY");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
