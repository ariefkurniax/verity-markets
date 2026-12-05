import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PublicKey } from '@solana/web3.js';
import {
  ActivityItem,
  IS_PLACEHOLDER_PROGRAM,
  Market,
  PROGRAM_ID,
  Position,
  STATUS_LABELS,
  Status,
  arbitrateResolutionIx,
  cancelMarketIx,
  claimFeeIx,
  claimIx,
  claimableAmount,
  claimableFee,
  createMarketIx,
  disputeResolutionIx,
  explorerAddr,
  explorerTx,
  fetchActivity,
  fetchMarkets,
  fetchPosition,
  fetchWalletPositions,
  finalizeResolutionIx,
  impliedYes,
  lamportsToSol,
  marketPda,
  placeBetIx,
  previewPayout,
  proposeResolutionIx,
  sha256,
  shortAddr,
  solToLamports,
  totalPool,
} from './lib/verity';
import { useWallet } from './lib/wallet';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      intervalMs,
    );
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function fmtCountdown(secs: number): string {
  if (secs <= 0) return 'ended';
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtDateTime(ts: number): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fmtRelative(ts: number | null): string {
  if (!ts) return '';
  const diff = Math.floor(Date.now() / 1000) - ts;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function outcomeLabel(o: number): string {
  return o === 1 ? 'YES' : o === 0 ? 'NO' : '—';
}

type Toast = {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
  sig?: string;
};

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export default function App() {
  const wallet = useWallet();
  const now = useNow();
  const [markets, setMarkets] = useState<Market[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'open' | 'resolving' | 'done'>(
    'all',
  );
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [myPositions, setMyPositions] = useState<Position[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);

  const pushToast = useCallback(
    (kind: Toast['kind'], text: string, sig?: string) => {
      const id = ++toastId.current;
      setToasts((t) => [...t.slice(-3), { id, kind, text, sig }]);
      setTimeout(
        () => setToasts((t) => t.filter((x) => x.id !== id)),
        kind === 'error' ? 12000 : 8000,
      );
    },
    [],
  );

  const loadMarkets = useCallback(async () => {
    try {
      const ms = await fetchMarkets();
      setMarkets(ms);
      setLoadError(null);
    } catch (e) {
      setLoadError(
        e instanceof Error ? e.message : 'Failed to load markets from chain.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const loadActivity = useCallback(async () => {
    try {
      setActivity(await fetchActivity(12));
    } catch {
      // activity feed is best-effort
    }
  }, []);

  useEffect(() => {
    void loadMarkets();
    void loadActivity();
    const id = setInterval(() => {
      void loadMarkets();
      void loadActivity();
    }, 20000);
    return () => clearInterval(id);
  }, [loadMarkets, loadActivity]);

  useEffect(() => {
    if (!wallet.publicKey) {
      setMyPositions([]);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const ps = await fetchWalletPositions(wallet.publicKey!);
        if (!cancelled) setMyPositions(ps);
      } catch {
        // best effort
      }
    };
    void load();
    const id = setInterval(load, 20000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [wallet.publicKey, markets.length]);

  const stats = useMemo(() => {
    const pool = markets.reduce((acc, m) => acc + totalPool(m), 0n);
    const bettors = markets.reduce((acc, m) => acc + m.bettorCount, 0);
    const open = markets.filter(
      (m) => m.status === Status.Open && now < m.closeTs,
    ).length;
    return { count: markets.length, pool, bettors, open };
  }, [markets, now]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    markets.forEach((m) => m.category && set.add(m.category));
    return Array.from(set).sort();
  }, [markets]);

  const visible = useMemo(() => {
    return markets.filter((m) => {
      if (filter === 'open' && !(m.status === Status.Open && now < m.closeTs))
        return false;
      if (
        filter === 'resolving' &&
        !(m.status === Status.Proposed || m.status === Status.Disputed)
      )
        return false;
      if (
        filter === 'done' &&
        !(m.status === Status.Resolved || m.status === Status.Cancelled)
      )
        return false;
      if (categoryFilter !== 'all' && m.category !== categoryFilter)
        return false;
      if (
        search &&
        !m.question.toLowerCase().includes(search.toLowerCase()) &&
        !m.category.toLowerCase().includes(search.toLowerCase())
      )
        return false;
      return true;
    });
  }, [markets, filter, categoryFilter, search, now]);

  const selectedMarket = useMemo(
    () => markets.find((m) => m.pubkey.toBase58() === selected) ?? null,
    [markets, selected],
  );

  const positionByMarket = useMemo(() => {
    const map = new Map<string, Position>();
    myPositions.forEach((p) => map.set(p.market.toBase58(), p));
    return map;
  }, [myPositions]);

  const claimableCount = useMemo(() => {
    let n = 0;
    for (const m of markets) {
      const p = positionByMarket.get(m.pubkey.toBase58());
      if (p && claimableAmount(m, p) > 0n) n++;
    }
    return n;
  }, [markets, positionByMarket]);

  const afterTx = useCallback(async () => {
    await loadMarkets();
    await loadActivity();
  }, [loadMarkets, loadActivity]);

  return (
    <div className="app">
      <Header onCreate={() => setShowCreate(true)} pushToast={pushToast} />

      <section className="hero">
        <div className="hero-inner">
          <h1>
            Prediction markets anyone can launch,
            <span className="grad"> everyone can verify.</span>
          </h1>
          <p className="hero-sub">
            Launch a binary market in seconds. A resolver proposes the outcome
            with evidence, anyone can dispute it with a bond, and payouts
            settle instantly from a transparent on-chain pool — all on Solana.
          </p>
          <div className="hero-actions">
            <button className="btn primary" onClick={() => setShowCreate(true)}>
              Create a market
            </button>
            <a className="btn ghost" href="#markets">
              Browse markets
            </a>
          </div>
          <div className="stats-row">
            <div className="stat">
              <span className="stat-value">{stats.count}</span>
              <span className="stat-label">Markets</span>
            </div>
            <div className="stat">
              <span className="stat-value">{stats.open}</span>
              <span className="stat-label">Open now</span>
            </div>
            <div className="stat">
              <span className="stat-value">
                {lamportsToSol(stats.pool)} SOL
              </span>
              <span className="stat-label">Total pool</span>
            </div>
            <div className="stat">
              <span className="stat-value">{stats.bettors}</span>
              <span className="stat-label">Bettors</span>
            </div>
          </div>
        </div>
      </section>

      {IS_PLACEHOLDER_PROGRAM && (
        <div className="banner warn">
          <strong>Program not deployed yet.</strong> Set{' '}
          <code>VITE_PROGRAM_ID</code> in <code>app/.env</code> to the devnet
          program ID (see <code>.env.example</code>). Wallet, airdrop and UI
          flows work now; markets will load live from chain once the ID is
          set.
        </div>
      )}

      {loadError && !IS_PLACEHOLDER_PROGRAM && (
        <div className="banner error">
          Could not read markets from devnet: {loadError}{' '}
          <button className="link-btn" onClick={() => void loadMarkets()}>
            Retry
          </button>
        </div>
      )}

      <main className="layout">
        <section className="markets-col" id="markets">
          <div className="toolbar">
            <div className="tabs">
              {(
                [
                  ['all', 'All'],
                  ['open', 'Open'],
                  ['resolving', 'Resolving'],
                  ['done', 'Settled'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  className={`tab ${filter === key ? 'active' : ''}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="toolbar-right">
              {categories.length > 0 && (
                <select
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  aria-label="Category"
                >
                  <option value="all">All categories</option>
                  {categories.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              )}
              <input
                className="search"
                placeholder="Search markets…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {claimableCount > 0 && (
            <div className="banner success">
              You have {claimableCount} claimable position
              {claimableCount > 1 ? 's' : ''}. Open the market to claim your
              payout.
            </div>
          )}

          {loading ? (
            <div className="empty">
              <div className="spinner" />
              <p>Loading markets from Solana devnet…</p>
            </div>
          ) : visible.length === 0 ? (
            <div className="empty">
              <div className="empty-icon">◎</div>
              <h3>
                {markets.length === 0
                  ? 'No markets yet'
                  : 'No markets match your filters'}
              </h3>
              <p>
                {markets.length === 0
                  ? 'Be the first to launch a market. It takes one transaction — set a question, a close time, and a resolver, and your community can start betting with real skin in the game.'
                  : 'Try a different filter or search term.'}
              </p>
              {markets.length === 0 && (
                <button
                  className="btn primary"
                  onClick={() => setShowCreate(true)}
                >
                  Create the first market
                </button>
              )}
            </div>
          ) : (
            <div className="grid">
              {visible.map((m) => (
                <MarketCard
                  key={m.pubkey.toBase58()}
                  market={m}
                  now={now}
                  position={positionByMarket.get(m.pubkey.toBase58())}
                  selected={selected === m.pubkey.toBase58()}
                  onSelect={() => setSelected(m.pubkey.toBase58())}
                />
              ))}
            </div>
          )}

          <ActivityFeed items={activity} />
        </section>

        <aside className="detail-col">
          {selectedMarket ? (
            <MarketDetail
              market={selectedMarket}
              now={now}
              pushToast={pushToast}
              afterTx={afterTx}
              onClose={() => setSelected(null)}
            />
          ) : (
            <div className="detail-placeholder">
              <h3>How Verity works</h3>
              <ol className="how">
                <li>
                  <strong>Create.</strong> Anyone launches a YES/NO market and
                  posts a bond. Betting opens instantly.
                </li>
                <li>
                  <strong>Bet.</strong> Bettors back YES or NO with SOL.
                  Prices come from the pool — the implied probability is
                  always visible.
                </li>
                <li>
                  <strong>Resolve with evidence.</strong> After close, the
                  resolver proposes the outcome with a public evidence link.
                </li>
                <li>
                  <strong>Dispute if it’s wrong.</strong> Anyone can challenge
                  during the dispute window by matching the bond. An arbiter
                  settles, and the honest side keeps both bonds.
                </li>
                <li>
                  <strong>Claim.</strong> Winners claim their share of the
                  pool instantly. No custodian, no waiting.
                </li>
              </ol>
              <p className="muted">
                Select a market to bet, resolve, dispute, or claim.
              </p>
              <div className="program-box">
                <span className="muted">Program</span>
                {IS_PLACEHOLDER_PROGRAM ? (
                  <span className="mono">not deployed yet</span>
                ) : (
                  <a
                    className="mono"
                    href={explorerAddr(PROGRAM_ID.toBase58())}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {shortAddr(PROGRAM_ID.toBase58())} ↗
                  </a>
                )}
                <span className="muted">Network</span>
                <span>Solana devnet</span>
              </div>
            </div>
          )}
        </aside>
      </main>

      <footer className="footer">
        <span>Verity Markets — built on Solana devnet.</span>
        <span className="muted">
          Devnet only. Bets use test SOL with no real-world value.
        </span>
      </footer>

      {showCreate && (
        <CreateMarketModal
          onClose={() => setShowCreate(false)}
          pushToast={pushToast}
          afterTx={async (marketAddr) => {
            setShowCreate(false);
            await afterTx();
            if (marketAddr) setSelected(marketAddr);
          }}
        />
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            <span>{t.text}</span>
            {t.sig && (
              <a href={explorerTx(t.sig)} target="_blank" rel="noreferrer">
                View tx ↗
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Header / wallet
// ---------------------------------------------------------------------------

function Header({
  onCreate,
  pushToast,
}: {
  onCreate: () => void;
  pushToast: (k: Toast['kind'], text: string, sig?: string) => void;
}) {
  const wallet = useWallet();
  const [menuOpen, setMenuOpen] = useState(false);
  const [airdropping, setAirdropping] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const doConnect = async (kind: 'phantom' | 'solflare') => {
    setMenuOpen(false);
    try {
      await wallet.connectInjected(kind);
      pushToast('success', `Connected with ${kind === 'phantom' ? 'Phantom' : 'Solflare'}.`);
    } catch (e) {
      pushToast('error', e instanceof Error ? e.message : 'Connection failed.');
    }
  };

  const doDemo = () => {
    setMenuOpen(false);
    wallet.connectDemo();
    pushToast(
      'info',
      'Demo wallet active (devnet). Use the airdrop button to get test SOL.',
    );
  };

  const doAirdrop = async () => {
    setAirdropping(true);
    try {
      const sig = await wallet.requestAirdrop();
      pushToast('success', 'Airdrop confirmed: 1 SOL added.', sig);
    } catch (e) {
      pushToast(
        'error',
        e instanceof Error
          ? `Airdrop failed: ${e.message}. Devnet faucets rate-limit — wait a moment and retry.`
          : 'Airdrop failed. Wait a moment and retry.',
      );
    } finally {
      setAirdropping(false);
    }
  };

  const copyAddr = async () => {
    if (!wallet.publicKey) return;
    try {
      await navigator.clipboard.writeText(wallet.publicKey.toBase58());
      pushToast('success', 'Address copied.');
    } catch {
      pushToast('error', 'Could not copy address.');
    }
  };

  return (
    <header className="header">
      <div className="brand">
        <span className="logo">V</span>
        <div>
          <div className="brand-name">Verity Markets</div>
          <div className="brand-tag">Anyone can launch. Everyone can verify.</div>
        </div>
      </div>
      <div className="header-actions">
        <button className="btn ghost hide-sm" onClick={onCreate}>
          + Create market
        </button>
        <div className="wallet-wrap" ref={menuRef}>
          {wallet.publicKey ? (
            <>
              <button
                className="btn wallet-btn"
                onClick={() => setMenuOpen((v) => !v)}
              >
                <span className={`dot ${wallet.kind === 'demo' ? 'demo' : ''}`} />
                <span className="mono">{shortAddr(wallet.publicKey.toBase58())}</span>
                <span className="balance">
                  {wallet.balance === null
                    ? '…'
                    : `${lamportsToSol(BigInt(wallet.balance))} SOL`}
                </span>
              </button>
              {menuOpen && (
                <div className="menu">
                  <div className="menu-head">
                    <span className="muted">
                      {wallet.kind === 'demo'
                        ? 'Demo wallet (devnet)'
                        : wallet.kind === 'phantom'
                          ? 'Phantom'
                          : 'Solflare'}
                    </span>
                    <span className="mono small">
                      {shortAddr(wallet.publicKey.toBase58())}
                    </span>
                  </div>
                  {wallet.kind === 'demo' && (
                    <p className="menu-note">
                      This is a local devnet keypair stored in your browser.
                      It holds test SOL only — never send real funds to it.
                    </p>
                  )}
                  <button className="menu-item" onClick={doAirdrop} disabled={airdropping}>
                    {airdropping ? 'Requesting…' : 'Airdrop 1 SOL (devnet)'}
                  </button>
                  <button className="menu-item" onClick={copyAddr}>
                    Copy address
                  </button>
                  <a
                    className="menu-item"
                    href={explorerAddr(wallet.publicKey.toBase58())}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View on Explorer ↗
                  </a>
                  <button
                    className="menu-item danger"
                    onClick={() => {
                      setMenuOpen(false);
                      void wallet.disconnect();
                    }}
                  >
                    Disconnect
                  </button>
                </div>
              )}
            </>
          ) : (
            <>
              <button
                className="btn primary"
                onClick={() => setMenuOpen((v) => !v)}
                disabled={wallet.connecting}
              >
                {wallet.connecting ? 'Connecting…' : 'Connect wallet'}
              </button>
              {menuOpen && (
                <div className="menu">
                  <button className="menu-item" onClick={() => void doConnect('phantom')}>
                    Phantom {wallet.hasPhantom ? '' : '(not detected)'}
                  </button>
                  <button className="menu-item" onClick={() => void doConnect('solflare')}>
                    Solflare {wallet.hasSolflare ? '' : '(not detected)'}
                  </button>
                  <div className="menu-sep" />
                  <button className="menu-item" onClick={doDemo}>
                    Demo wallet (devnet)
                  </button>
                  <p className="menu-note">
                    No wallet? The demo wallet creates a devnet keypair in
                    your browser so you can try every flow with test SOL.
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </header>
  );
}

// ---------------------------------------------------------------------------
// Market card
// ---------------------------------------------------------------------------

function MarketCard({
  market: m,
  now,
  position,
  selected,
  onSelect,
}: {
  market: Market;
  now: number;
  position?: Position;
  selected: boolean;
  onSelect: () => void;
}) {
  const yesPct = Math.round(impliedYes(m) * 100);
  const isOpen = m.status === Status.Open && now < m.closeTs;
  const claimable = position ? claimableAmount(m, position) : 0n;

  return (
    <article
      className={`card ${selected ? 'selected' : ''}`}
      onClick={onSelect}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && onSelect()}
    >
      <div className="card-top">
        <span className="chip">{m.category || 'General'}</span>
        <span className={`status status-${m.status}`}>
          {STATUS_LABELS[m.status]}
        </span>
      </div>
      <h3 className="card-q">{m.question}</h3>
      <PoolBar yesPct={yesPct} />
      <div className="card-meta">
        <span>
          Pool <strong>{lamportsToSol(totalPool(m))} SOL</strong>
        </span>
        <span>
          {m.bettorCount} bettor{m.bettorCount === 1 ? '' : 's'}
        </span>
        <span>
          {isOpen
            ? `Closes in ${fmtCountdown(m.closeTs - now)}`
            : m.status === Status.Open
              ? 'Awaiting resolution'
              : `Closed ${fmtDateTime(m.closeTs)}`}
        </span>
      </div>
      {m.status === Status.Resolved && (
        <div className="card-result">
          Result: <strong className={m.finalOutcome === 1 ? 'yes' : 'no'}>
            {outcomeLabel(m.finalOutcome)}
          </strong>
        </div>
      )}
      {position && (position.yesAmount > 0n || position.noAmount > 0n) && (
        <div className="card-position">
          Your bet:{' '}
          {position.yesAmount > 0n && (
            <span className="yes">{lamportsToSol(position.yesAmount)} YES</span>
          )}
          {position.yesAmount > 0n && position.noAmount > 0n && ' · '}
          {position.noAmount > 0n && (
            <span className="no">{lamportsToSol(position.noAmount)} NO</span>
          )}
          {claimable > 0n && (
            <span className="claimable">
              {' '}— claim {lamportsToSol(claimable)} SOL
            </span>
          )}
        </div>
      )}
    </article>
  );
}

function PoolBar({ yesPct }: { yesPct: number }) {
  return (
    <div className="poolbar-wrap">
      <div className="poolbar">
        <div className="poolbar-yes" style={{ width: `${yesPct}%` }} />
      </div>
      <div className="poolbar-labels">
        <span className="yes">YES {yesPct}%</span>
        <span className="no">NO {100 - yesPct}%</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Market detail
// ---------------------------------------------------------------------------

function MarketDetail({
  market: m,
  now,
  pushToast,
  afterTx,
  onClose,
}: {
  market: Market;
  now: number;
  pushToast: (k: Toast['kind'], text: string, sig?: string) => void;
  afterTx: () => Promise<void>;
  onClose: () => void;
}) {
  const wallet = useWallet();
  const [position, setPosition] = useState<Position | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [side, setSide] = useState<0 | 1>(1);
  const [amount, setAmount] = useState('0.1');
  const [proposeOutcome, setProposeOutcome] = useState<0 | 1>(1);
  const [evidenceUri, setEvidenceUri] = useState('');

  const pk = wallet.publicKey;
  const isCreator = !!pk && pk.equals(m.creator);
  const isResolver = !!pk && pk.equals(m.resolver);
  const isArbiter = !!pk && pk.equals(m.arbiter);
  const isOpen = m.status === Status.Open && now < m.closeTs;
  const disputeDeadline = m.proposedTs + m.disputeSecs;
  const disputeLeft = disputeDeadline - now;
  const yesPct = Math.round(impliedYes(m) * 100);

  const loadPosition = useCallback(async () => {
    if (!pk) {
      setPosition(null);
      return;
    }
    try {
      setPosition(await fetchPosition(m.pubkey, pk));
    } catch {
      // best effort
    }
  }, [m.pubkey, pk]);

  useEffect(() => {
    void loadPosition();
  }, [loadPosition, m.yesPool, m.noPool, m.status]);

  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    try {
      const sig = await fn();
      pushToast('success', `${label} confirmed.`, sig);
      await afterTx();
      await loadPosition();
    } catch (e) {
      pushToast(
        'error',
        `${label} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setBusy(null);
    }
  };

  const amountLamports = solToLamports(amount);
  const payoutPreview =
    amountLamports !== null ? previewPayout(m, side, amountLamports) : null;

  const doBet = () =>
    run('Bet', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      if (amountLamports === null) throw new Error('Enter a valid SOL amount.');
      return wallet.sendInstructions([
        placeBetIx(pk, m.pubkey, side, amountLamports),
      ]);
    });

  const doPropose = () =>
    run('Propose resolution', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      const uri = evidenceUri.trim();
      if (!uri) throw new Error('Add an evidence link so anyone can verify.');
      const hash = await sha256(uri);
      return wallet.sendInstructions([
        proposeResolutionIx(pk, m.pubkey, proposeOutcome, hash, uri),
      ]);
    });

  const doDispute = () =>
    run('Dispute', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      return wallet.sendInstructions([disputeResolutionIx(pk, m.pubkey)]);
    });

  const doFinalize = () =>
    run('Finalize', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      return wallet.sendInstructions([finalizeResolutionIx(pk, m)]);
    });

  const doArbitrate = (outcome: 0 | 1) =>
    run('Arbitrate', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      return wallet.sendInstructions([
        arbitrateResolutionIx(pk, m, outcome),
      ]);
    });

  const doClaim = () =>
    run('Claim', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      return wallet.sendInstructions([claimIx(pk, m.pubkey)]);
    });

  const doClaimFee = () =>
    run('Claim fee', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      return wallet.sendInstructions([claimFeeIx(pk, m.pubkey)]);
    });

  const doCancel = () =>
    run('Cancel market', async () => {
      if (!pk) throw new Error('Connect a wallet first.');
      return wallet.sendInstructions([cancelMarketIx(pk, m.pubkey)]);
    });

  const claimable = position ? claimableAmount(m, position) : 0n;
  const fee = claimableFee(m);
  const evidenceHashHex = Array.from(m.evidenceHash)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const hasEvidence = m.evidenceUri.length > 0;

  return (
    <div className="detail">
      <button className="detail-close" onClick={onClose} aria-label="Close">
        ×
      </button>
      <div className="card-top">
        <span className="chip">{m.category || 'General'}</span>
        <span className={`status status-${m.status}`}>
          {STATUS_LABELS[m.status]}
        </span>
      </div>
      <h2 className="detail-q">{m.question}</h2>

      <PoolBar yesPct={yesPct} />
      <div className="detail-stats">
        <div>
          <span className="muted">YES pool</span>
          <strong className="yes">{lamportsToSol(m.yesPool)} SOL</strong>
        </div>
        <div>
          <span className="muted">NO pool</span>
          <strong className="no">{lamportsToSol(m.noPool)} SOL</strong>
        </div>
        <div>
          <span className="muted">Total</span>
          <strong>{lamportsToSol(totalPool(m))} SOL</strong>
        </div>
        <div>
          <span className="muted">Bettors</span>
          <strong>{m.bettorCount}</strong>
        </div>
        <div>
          <span className="muted">Creator fee</span>
          <strong>{(m.creatorFeeBps / 100).toFixed(2)}%</strong>
        </div>
        <div>
          <span className="muted">Bond</span>
          <strong>{lamportsToSol(m.bondAmount)} SOL</strong>
        </div>
      </div>

      <div className="timeline">
        <div className="tl-row">
          <span className="tl-dot done" />
          <div>
            <strong>Created</strong>
            <span className="muted"> {fmtDateTime(m.createdTs)}</span>
          </div>
        </div>
        <div className="tl-row">
          <span className={`tl-dot ${now >= m.closeTs ? 'done' : 'active'}`} />
          <div>
            <strong>{now >= m.closeTs ? 'Betting closed' : 'Betting open'}</strong>
            <span className="muted">
              {' '}
              {now >= m.closeTs
                ? fmtDateTime(m.closeTs)
                : `closes in ${fmtCountdown(m.closeTs - now)} (${fmtDateTime(m.closeTs)})`}
            </span>
          </div>
        </div>
        <div className="tl-row">
          <span
            className={`tl-dot ${m.status >= Status.Proposed && m.status !== Status.Cancelled ? 'done' : ''}`}
          />
          <div>
            <strong>Resolution proposed</strong>
            {m.proposedOutcome !== 255 ? (
              <span className="muted">
                {' '}
                — {outcomeLabel(m.proposedOutcome)} at {fmtDateTime(m.proposedTs)}
              </span>
            ) : (
              <span className="muted"> — waiting for the resolver</span>
            )}
            {hasEvidence && (
              <div className="evidence">
                Evidence:{' '}
                <a href={m.evidenceUri} target="_blank" rel="noreferrer">
                  {m.evidenceUri}
                </a>
                <div className="mono small muted" title={evidenceHashHex}>
                  sha256 {evidenceHashHex.slice(0, 16)}…
                </div>
              </div>
            )}
          </div>
        </div>
        {m.status === Status.Proposed && (
          <div className="tl-row">
            <span className="tl-dot active" />
            <div>
              <strong>Dispute window</strong>
              <span className="muted">
                {' '}
                {disputeLeft > 0
                  ? `ends in ${fmtCountdown(disputeLeft)}`
                  : 'ended — ready to finalize'}
              </span>
            </div>
          </div>
        )}
        {m.status === Status.Disputed && (
          <div className="tl-row">
            <span className="tl-dot active" />
            <div>
              <strong>Disputed</strong>
              <span className="muted">
                {' '}
                by {shortAddr(m.disputer.toBase58())} — awaiting arbiter
              </span>
            </div>
          </div>
        )}
        {(m.status === Status.Resolved || m.status === Status.Cancelled) && (
          <div className="tl-row">
            <span className="tl-dot done" />
            <div>
              <strong>
                {m.status === Status.Resolved
                  ? `Resolved: ${outcomeLabel(m.finalOutcome)}`
                  : 'Cancelled — bets refundable'}
              </strong>
            </div>
          </div>
        )}
      </div>

      <div className="people">
        <AddrRow label="Creator" pk={m.creator} you={isCreator} />
        <AddrRow label="Resolver" pk={m.resolver} you={isResolver} />
        <AddrRow label="Arbiter" pk={m.arbiter} you={isArbiter} />
        <AddrRow label="Market" pk={m.pubkey} />
      </div>

      {position && (position.yesAmount > 0n || position.noAmount > 0n) && (
        <div className="your-position">
          <strong>Your position</strong>
          <div className="pos-row">
            <span className="yes">YES {lamportsToSol(position.yesAmount)} SOL</span>
            <span className="no">NO {lamportsToSol(position.noAmount)} SOL</span>
          </div>
          {m.status === Status.Resolved && (
            <div className="muted">
              {claimable > 0n
                ? `You can claim ${lamportsToSol(claimable)} SOL.`
                : 'This position did not win.'}
            </div>
          )}
          {m.status === Status.Cancelled && (
            <div className="muted">
              Refund available: {lamportsToSol(claimable)} SOL.
            </div>
          )}
        </div>
      )}

      {/* Bet panel */}
      {isOpen && (
        <div className="panel">
          <h4>Place a bet</h4>
          <div className="side-toggle">
            <button
              className={`side yes ${side === 1 ? 'active' : ''}`}
              onClick={() => setSide(1)}
            >
              YES · {yesPct}%
            </button>
            <button
              className={`side no ${side === 0 ? 'active' : ''}`}
              onClick={() => setSide(0)}
            >
              NO · {100 - yesPct}%
            </button>
          </div>
          <label className="field">
            <span>Amount (SOL)</span>
            <div className="amount-row">
              <input
                type="number"
                min="0"
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
              {[0.05, 0.1, 0.5, 1].map((v) => (
                <button
                  key={v}
                  className="chip-btn"
                  onClick={() => setAmount(String(v))}
                >
                  {v}
                </button>
              ))}
            </div>
          </label>
          {payoutPreview !== null && amountLamports !== null && (
            <div className="preview">
              If {outcomeLabel(side)} wins now, you receive ≈{' '}
              <strong>{lamportsToSol(payoutPreview)} SOL</strong>
              <span className="muted">
                {' '}
                (profit {lamportsToSol(payoutPreview - amountLamports)} SOL,
                after {(m.creatorFeeBps / 100).toFixed(2)}% creator fee; final
                payout depends on the closing pool)
              </span>
            </div>
          )}
          {!pk ? (
            <p className="muted">Connect a wallet (or the demo wallet) to bet.</p>
          ) : (
            <button
              className="btn primary full"
              onClick={doBet}
              disabled={busy !== null || amountLamports === null}
            >
              {busy === 'Bet'
                ? 'Confirming…'
                : `Bet ${amount || '0'} SOL on ${outcomeLabel(side)}`}
            </button>
          )}
        </div>
      )}

      {/* Resolution actions */}
      {m.status === Status.Open && now >= m.closeTs && (
        <div className="panel">
          <h4>Resolve this market</h4>
          {isResolver ? (
            <>
              <p className="muted">
                You are the resolver. Propose the outcome with a public
                evidence link. Anyone can dispute it during the{' '}
                {fmtCountdown(m.disputeSecs)} window by matching your{' '}
                {lamportsToSol(m.bondAmount)} SOL bond.
              </p>
              <div className="side-toggle">
                <button
                  className={`side yes ${proposeOutcome === 1 ? 'active' : ''}`}
                  onClick={() => setProposeOutcome(1)}
                >
                  YES happened
                </button>
                <button
                  className={`side no ${proposeOutcome === 0 ? 'active' : ''}`}
                  onClick={() => setProposeOutcome(0)}
                >
                  NO
                </button>
              </div>
              <label className="field">
                <span>Evidence link (URL)</span>
                <input
                  type="url"
                  placeholder="https://… link proving the outcome"
                  value={evidenceUri}
                  onChange={(e) => setEvidenceUri(e.target.value)}
                />
              </label>
              <button
                className="btn primary full"
                onClick={doPropose}
                disabled={busy !== null || !evidenceUri.trim()}
              >
                {busy === 'Propose resolution'
                  ? 'Confirming…'
                  : `Propose ${outcomeLabel(proposeOutcome)} with evidence`}
              </button>
            </>
          ) : (
            <p className="muted">
              Betting is closed. Waiting for the resolver (
              {shortAddr(m.resolver.toBase58())}) to propose the outcome with
              evidence.
            </p>
          )}
        </div>
      )}

      {m.status === Status.Proposed && (
        <div className="panel">
          <h4>Proposed: {outcomeLabel(m.proposedOutcome)}</h4>
          {disputeLeft > 0 ? (
            <>
              <p className="muted">
                Dispute window ends in {fmtCountdown(disputeLeft)}. If the
                proposal is wrong, dispute it by posting the{' '}
                {lamportsToSol(m.bondAmount)} SOL bond — the arbiter decides,
                and the honest side keeps both bonds.
              </p>
              {!pk ? (
                <p className="muted">Connect a wallet to dispute.</p>
              ) : isResolver ? (
                <p className="muted">You proposed this outcome; you cannot dispute it.</p>
              ) : (
                <button
                  className="btn danger full"
                  onClick={doDispute}
                  disabled={busy !== null}
                >
                  {busy === 'Dispute'
                    ? 'Confirming…'
                    : `Dispute (bond ${lamportsToSol(m.bondAmount)} SOL)`}
                </button>
              )}
            </>
          ) : (
            <>
              <p className="muted">
                The dispute window has ended with no challenge. Anyone can
                finalize — the resolver’s bond is returned and winners can
                claim.
              </p>
              {!pk ? (
                <p className="muted">Connect a wallet to finalize.</p>
              ) : (
                <button
                  className="btn primary full"
                  onClick={doFinalize}
                  disabled={busy !== null}
                >
                  {busy === 'Finalize' ? 'Confirming…' : 'Finalize resolution'}
                </button>
              )}
            </>
          )}
        </div>
      )}

      {m.status === Status.Disputed && (
        <div className="panel">
          <h4>Disputed — arbiter decision needed</h4>
          <p className="muted">
            Resolver proposed {outcomeLabel(m.proposedOutcome)};{' '}
            {shortAddr(m.disputer.toBase58())} disputed. If the arbiter agrees
            with the proposal, the resolver keeps both bonds; otherwise the
            disputer does.
          </p>
          {isArbiter ? (
            <div className="side-toggle">
              <button
                className="side yes"
                onClick={() => doArbitrate(1)}
                disabled={busy !== null}
              >
                Rule YES
              </button>
              <button
                className="side no"
                onClick={() => doArbitrate(0)}
                disabled={busy !== null}
              >
                Rule NO
              </button>
            </div>
          ) : (
            <p className="muted">
              Waiting for the arbiter ({shortAddr(m.arbiter.toBase58())}).
            </p>
          )}
        </div>
      )}

      {(m.status === Status.Resolved || m.status === Status.Cancelled) &&
        position &&
        claimable > 0n && (
          <div className="panel">
            <h4>{m.status === Status.Cancelled ? 'Refund' : 'Your payout'}</h4>
            <p className="muted">
              {m.status === Status.Cancelled
                ? `Claim your full refund of ${lamportsToSol(claimable)} SOL.`
                : `You won. Claim ${lamportsToSol(claimable)} SOL from the pool.`}
            </p>
            <button
              className="btn primary full"
              onClick={doClaim}
              disabled={busy !== null}
            >
              {busy === 'Claim'
                ? 'Confirming…'
                : `Claim ${lamportsToSol(claimable)} SOL`}
            </button>
          </div>
        )}

      {isCreator && m.status === Status.Resolved && !m.feeClaimed && (
        <div className="panel">
          <h4>Creator fee</h4>
          <p className="muted">
            {fee > 0n
              ? `Your creator fee of ${lamportsToSol(fee)} SOL is ready.`
              : 'No fee is due (the winning pool was empty, so bets were refunded).'}
          </p>
          {fee > 0n && (
            <button
              className="btn primary full"
              onClick={doClaimFee}
              disabled={busy !== null}
            >
              {busy === 'Claim fee'
                ? 'Confirming…'
                : `Claim fee ${lamportsToSol(fee)} SOL`}
            </button>
          )}
        </div>
      )}

      {isCreator && m.status === Status.Open && now < m.closeTs && (
        <div className="panel subtle">
          <p className="muted">
            As creator you can cancel this market before it closes. Your bond
            is returned and every bettor can claim a full refund.
          </p>
          <button
            className="btn ghost full"
            onClick={doCancel}
            disabled={busy !== null}
          >
            {busy === 'Cancel market' ? 'Confirming…' : 'Cancel market'}
          </button>
        </div>
      )}
    </div>
  );
}

function AddrRow({
  label,
  pk,
  you,
}: {
  label: string;
  pk: PublicKey;
  you?: boolean;
}) {
  const addr = pk.toBase58();
  return (
    <div className="addr-row">
      <span className="muted">{label}</span>
      <a href={explorerAddr(addr)} target="_blank" rel="noreferrer" className="mono">
        {shortAddr(addr)} ↗
      </a>
      {you && <span className="you-badge">you</span>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Activity feed
// ---------------------------------------------------------------------------

function ActivityFeed({ items }: { items: ActivityItem[] }) {
  if (IS_PLACEHOLDER_PROGRAM) return null;
  return (
    <section className="activity">
      <h3>Recent activity</h3>
      {items.length === 0 ? (
        <p className="muted">No program transactions yet.</p>
      ) : (
        <ul className="activity-list">
          {items.map((it) => (
            <li key={it.signature} className={it.err ? 'err' : ''}>
              <div className="activity-main">
                <span className="activity-label">
                  {it.label}
                  {it.err ? ' (failed)' : ''}
                </span>
                <span className="muted">{fmtRelative(it.blockTime)}</span>
                <a
                  className="mono small"
                  href={explorerTx(it.signature)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {shortAddr(it.signature)} ↗
                </a>
              </div>
              {it.logLines.map((l, i) => (
                <div key={i} className="activity-log mono small">
                  {l}
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Create market modal
// ---------------------------------------------------------------------------

function defaultCloseLocal(): string {
  const d = new Date(Date.now() + 24 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function CreateMarketModal({
  onClose,
  pushToast,
  afterTx,
}: {
  onClose: () => void;
  pushToast: (k: Toast['kind'], text: string, sig?: string) => void;
  afterTx: (marketAddr?: string) => Promise<void>;
}) {
  const wallet = useWallet();
  const [question, setQuestion] = useState('');
  const [category, setCategory] = useState('Crypto');
  const [closeLocal, setCloseLocal] = useState(defaultCloseLocal());
  const [disputeMins, setDisputeMins] = useState('60');
  const [feeBps, setFeeBps] = useState('100');
  const [bondSol, setBondSol] = useState('0.05');
  const [resolver, setResolver] = useState('');
  const [arbiter, setArbiter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (wallet.publicKey) {
      setResolver((r) => r || wallet.publicKey!.toBase58());
      setArbiter((a) => a || wallet.publicKey!.toBase58());
    }
  }, [wallet.publicKey]);

  const submit = async () => {
    setError(null);
    const pk = wallet.publicKey;
    if (!pk) {
      setError('Connect a wallet first (the demo wallet works).');
      return;
    }
    const q = question.trim();
    if (!q) return setError('Enter a question.');
    if (new TextEncoder().encode(q).length > 128)
      return setError('Question is too long (max 128 bytes).');
    const cat = category.trim() || 'General';
    if (new TextEncoder().encode(cat).length > 32)
      return setError('Category is too long (max 32 bytes).');
    const closeTs = Math.floor(new Date(closeLocal).getTime() / 1000);
    if (!Number.isFinite(closeTs) || closeTs <= Math.floor(Date.now() / 1000))
      return setError('Close time must be in the future.');
    const disputeSecs = Math.floor(Number(disputeMins) * 60);
    if (!Number.isFinite(disputeSecs) || disputeSecs < 60)
      return setError('Dispute window must be at least 1 minute.');
    const fee = Math.floor(Number(feeBps));
    if (!Number.isFinite(fee) || fee < 0 || fee > 500)
      return setError('Creator fee must be between 0 and 500 bps (5%).');
    const bond = solToLamports(bondSol);
    if (bond === null) return setError('Enter a valid bond amount in SOL.');
    let resolverPk: PublicKey;
    let arbiterPk: PublicKey;
    try {
      resolverPk = new PublicKey(resolver.trim());
      arbiterPk = new PublicKey(arbiter.trim());
    } catch {
      return setError('Resolver and arbiter must be valid Solana addresses.');
    }

    setBusy(true);
    try {
      const marketId = BigInt(Date.now());
      const ix = createMarketIx({
        creator: pk,
        marketId,
        closeTs,
        disputeSecs,
        creatorFeeBps: fee,
        bondLamports: bond,
        resolver: resolverPk,
        arbiter: arbiterPk,
        question: q,
        category: cat,
      });
      const sig = await wallet.sendInstructions([ix]);
      pushToast('success', 'Market created on devnet.', sig);
      await afterTx(marketPda(pk, marketId).toBase58());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Create a market</h3>
          <button className="detail-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {!wallet.publicKey && (
          <div className="banner warn">
            Connect a wallet first — the demo wallet (devnet) works and takes
            one click.
          </div>
        )}
        <label className="field">
          <span>Question (YES/NO)</span>
          <input
            placeholder="Will BTC close above $100k this Friday?"
            value={question}
            maxLength={128}
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>Category</span>
            <input
              list="verity-categories"
              value={category}
              maxLength={32}
              onChange={(e) => setCategory(e.target.value)}
            />
            <datalist id="verity-categories">
              {['Crypto', 'Sports', 'Esports', 'Tech', 'Politics', 'Culture', 'Other'].map(
                (c) => (
                  <option key={c} value={c} />
                ),
              )}
            </datalist>
          </label>
          <label className="field">
            <span>Betting closes</span>
            <input
              type="datetime-local"
              value={closeLocal}
              onChange={(e) => setCloseLocal(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Dispute window (minutes)</span>
            <input
              type="number"
              min="1"
              value={disputeMins}
              onChange={(e) => setDisputeMins(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Creator fee (bps, max 500)</span>
            <input
              type="number"
              min="0"
              max="500"
              value={feeBps}
              onChange={(e) => setFeeBps(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Your bond (SOL)</span>
            <input
              type="number"
              min="0"
              step="0.01"
              value={bondSol}
              onChange={(e) => setBondSol(e.target.value)}
            />
          </label>
        </div>
        <label className="field">
          <span>Resolver (proposes the outcome with evidence)</span>
          <input
            className="mono"
            value={resolver}
            onChange={(e) => setResolver(e.target.value)}
            placeholder="Solana address"
          />
        </label>
        <label className="field">
          <span>Arbiter (settles disputes)</span>
          <input
            className="mono"
            value={arbiter}
            onChange={(e) => setArbiter(e.target.value)}
            placeholder="Solana address"
          />
        </label>
        <p className="muted small">
          You post the bond now; it is returned when the market resolves
          undisputed, or goes to the honest side of a dispute. Resolver and
          arbiter default to your wallet — for community markets, pick people
          your bettors trust.
        </p>
        {error && <div className="banner error">{error}</div>}
        <div className="modal-actions">
          <button className="btn ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={() => void submit()}
            disabled={busy || !wallet.publicKey}
          >
            {busy ? 'Creating…' : 'Create market'}
          </button>
        </div>
      </div>
    </div>
  );
}
