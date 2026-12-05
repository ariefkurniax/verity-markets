import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { connection } from './verity';

export type WalletKind = 'phantom' | 'solflare' | 'demo';

interface InjectedProvider {
  isPhantom?: boolean;
  isSolflare?: boolean;
  publicKey?: PublicKey | { toString(): string } | null;
  connect: (opts?: { onlyIfTrusted?: boolean }) => Promise<unknown>;
  disconnect?: () => Promise<void>;
  signTransaction?: (tx: Transaction) => Promise<Transaction>;
  signAndSendTransaction?: (
    tx: Transaction,
  ) => Promise<{ signature: string } | string>;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
}

declare global {
  interface Window {
    solana?: InjectedProvider;
    solflare?: InjectedProvider;
  }
}

const DEMO_KEY_STORAGE = 'verity-demo-wallet-secret';

function loadOrCreateDemoKeypair(): Keypair {
  try {
    const raw = localStorage.getItem(DEMO_KEY_STORAGE);
    if (raw) {
      const arr = JSON.parse(raw) as number[];
      return Keypair.fromSecretKey(new Uint8Array(arr));
    }
  } catch {
    // fall through to creating a fresh keypair
  }
  const kp = Keypair.generate();
  try {
    localStorage.setItem(
      DEMO_KEY_STORAGE,
      JSON.stringify(Array.from(kp.secretKey)),
    );
  } catch {
    // storage unavailable; wallet still works for this session
  }
  return kp;
}

export interface WalletState {
  kind: WalletKind | null;
  publicKey: PublicKey | null;
  balance: number | null; // lamports
  connecting: boolean;
  hasPhantom: boolean;
  hasSolflare: boolean;
  connectInjected: (kind: 'phantom' | 'solflare') => Promise<void>;
  connectDemo: () => void;
  disconnect: () => Promise<void>;
  refreshBalance: () => Promise<void>;
  requestAirdrop: () => Promise<string>;
  sendInstructions: (
    ixs: TransactionInstruction[],
  ) => Promise<string>;
}

const WalletContext = createContext<WalletState | null>(null);

export function useWallet(): WalletState {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error('useWallet must be used within WalletProvider');
  return ctx;
}

function providerFor(kind: 'phantom' | 'solflare'): InjectedProvider | null {
  if (typeof window === 'undefined') return null;
  if (kind === 'phantom') {
    const p = window.solana;
    return p && p.isPhantom ? p : p ?? null;
  }
  return window.solflare ?? null;
}

function toPublicKey(
  pk: InjectedProvider['publicKey'],
): PublicKey | null {
  if (!pk) return null;
  try {
    return pk instanceof PublicKey ? pk : new PublicKey(pk.toString());
  } catch {
    return null;
  }
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [kind, setKind] = useState<WalletKind | null>(null);
  const [publicKey, setPublicKey] = useState<PublicKey | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [hasPhantom, setHasPhantom] = useState(false);
  const [hasSolflare, setHasSolflare] = useState(false);
  const demoKeypair = useRef<Keypair | null>(null);
  const providerRef = useRef<InjectedProvider | null>(null);

  useEffect(() => {
    const check = () => {
      setHasPhantom(!!window.solana?.isPhantom || !!window.solana);
      setHasSolflare(!!window.solflare);
    };
    check();
    const t = setTimeout(check, 800);
    return () => clearTimeout(t);
  }, []);

  const refreshBalance = useCallback(async () => {
    if (!publicKey) {
      setBalance(null);
      return;
    }
    try {
      setBalance(await connection.getBalance(publicKey));
    } catch {
      // keep last known balance on transient RPC errors
    }
  }, [publicKey]);

  useEffect(() => {
    void refreshBalance();
    const id = setInterval(() => void refreshBalance(), 15000);
    return () => clearInterval(id);
  }, [refreshBalance]);

  const connectInjected = useCallback(
    async (k: 'phantom' | 'solflare') => {
      const provider = providerFor(k);
      if (!provider) {
        throw new Error(
          k === 'phantom'
            ? 'Phantom wallet not found. Install Phantom or use the demo wallet.'
            : 'Solflare wallet not found. Install Solflare or use the demo wallet.',
        );
      }
      setConnecting(true);
      try {
        await provider.connect();
        const pk = toPublicKey(provider.publicKey);
        if (!pk) throw new Error('Wallet connected but returned no public key.');
        providerRef.current = provider;
        demoKeypair.current = null;
        setKind(k);
        setPublicKey(pk);
      } finally {
        setConnecting(false);
      }
    },
    [],
  );

  const connectDemo = useCallback(() => {
    const kp = loadOrCreateDemoKeypair();
    demoKeypair.current = kp;
    providerRef.current = null;
    setKind('demo');
    setPublicKey(kp.publicKey);
  }, []);

  const disconnect = useCallback(async () => {
    try {
      await providerRef.current?.disconnect?.();
    } catch {
      // ignore disconnect errors
    }
    providerRef.current = null;
    demoKeypair.current = null;
    setKind(null);
    setPublicKey(null);
    setBalance(null);
  }, []);

  // Confirm by polling signature status: websocket subscriptions are not
  // available in every network environment, polling works everywhere.
  const confirmByPolling = useCallback(
    async (signature: string): Promise<void> => {
      const start = Date.now();
      for (;;) {
        const st = (
          await connection.getSignatureStatuses([signature], {
            searchTransactionHistory: true,
          })
        ).value[0];
        if (st) {
          if (st.err) {
            throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
          }
          if (
            st.confirmationStatus === 'confirmed' ||
            st.confirmationStatus === 'finalized'
          ) {
            return;
          }
        }
        if (Date.now() - start > 90_000) {
          throw new Error('Transaction confirmation timed out.');
        }
        await new Promise((r) => setTimeout(r, 1200));
      }
    },
    [],
  );

  const requestAirdrop = useCallback(async (): Promise<string> => {
    if (!publicKey) throw new Error('Connect a wallet first.');
    let sig: string;
    try {
      sig = await connection.requestAirdrop(publicKey, LAMPORTS_PER_SOL);
    } catch {
      // The public devnet RPC faucet is closed (410). Fall back to a public
      // faucet-enabled devnet endpoint so the demo wallet stays usable.
      const res = await fetch('https://solana-devnet.g.alchemy.com/v2/demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'requestAirdrop',
          params: [publicKey.toBase58(), LAMPORTS_PER_SOL],
        }),
      });
      const j = (await res.json()) as { result?: string; error?: { message?: string } };
      if (!j.result) {
        throw new Error(
          j.error?.message ??
            'Airdrop failed. Try https://faucet.solana.com for devnet SOL.',
        );
      }
      sig = j.result;
    }
    await confirmByPolling(sig);
    await refreshBalance();
    return sig;
  }, [publicKey, refreshBalance, confirmByPolling]);

  const sendInstructions = useCallback(
    async (ixs: TransactionInstruction[]): Promise<string> => {
      if (!publicKey || !kind) throw new Error('Connect a wallet first.');
      const tx = new Transaction().add(...ixs);
      const latest = await connection.getLatestBlockhash('confirmed');
      tx.recentBlockhash = latest.blockhash;
      tx.feePayer = publicKey;

      let signature: string;
      if (kind === 'demo') {
        const kp = demoKeypair.current;
        if (!kp) throw new Error('Demo wallet keypair missing. Reconnect.');
        tx.sign(kp);
        signature = await connection.sendRawTransaction(tx.serialize(), {
          skipPreflight: false,
        });
      } else {
        const provider = providerRef.current;
        if (!provider) throw new Error('Wallet provider missing. Reconnect.');
        if (provider.signAndSendTransaction) {
          const res = await provider.signAndSendTransaction(tx);
          signature = typeof res === 'string' ? res : res.signature;
        } else if (provider.signTransaction) {
          const signed = await provider.signTransaction(tx);
          signature = await connection.sendRawTransaction(
            signed.serialize(),
            { skipPreflight: false },
          );
        } else {
          throw new Error('This wallet cannot sign transactions.');
        }
      }

      await confirmByPolling(signature);
      await refreshBalance();
      return signature;
    },
    [kind, publicKey, refreshBalance, confirmByPolling],
  );

  const value: WalletState = {
    kind,
    publicKey,
    balance,
    connecting,
    hasPhantom,
    hasSolflare,
    connectInjected,
    connectDemo,
    disconnect,
    refreshBalance,
    requestAirdrop,
    sendInstructions,
  };

  return (
    <WalletContext.Provider value={value}>{children}</WalletContext.Provider>
  );
}
