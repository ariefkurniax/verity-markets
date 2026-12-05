/**
 * Generate (or load) the role keypairs used by deploy/seed/e2e/tests.
 * Keypairs are stored as Solana-CLI-compatible JSON arrays under .keys/.
 * Devnet/local only — never fund these with real SOL.
 */
import { loadRoles, ROLE_NAMES } from "./common.js";

const roles = loadRoles();
for (const name of ROLE_NAMES) {
  console.log(`${name.padEnd(10)} ${roles[name].publicKey.toBase58()}`);
}
