import { useEffect, useRef, useState } from 'react';
import { useTurnup } from '../app/store';
import { api } from '../lib/api';
import { formatCkb, formatTime, shannonRatio, shortHash, toBigInt } from '../lib/format';
import { CopyText } from '../components/bits';

const EXPLORER = 'https://pudge.explorer.nervos.org/transaction/';

const MODE_TEXT = {
  live: 'Live Fiber nodes',
  simulated: 'Simulated Fiber cluster',
  testnet: 'CKB testnet',
  devnet: 'CKB devnet',
  offline: 'Local ledger, offline',
} as const;

export function Inspector() {
  const t = useTurnup();
  const open = t.inspectorOpen;
  const close = () => {
    t.setInspectorOpen(false);
    document.querySelector<HTMLElement>('.insp-btn')?.focus();
  };
  const closeBtn = useRef<HTMLButtonElement>(null);
  const [tokenVal, setTokenVal] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    void t.refreshInspector();
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        t.setInspectorOpen(false);
        document.querySelector<HTMLElement>('.insp-btn')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const insp = t.inspector;
  const ev = t.details?.event ?? null;
  const testnet = insp?.ckbMode === 'testnet';
  const offset = t.health?.clockOffsetMs ?? 0;

  const resetClock = async () => {
    if (!t.adminToken) return;
    setBusy(true);
    try {
      await api.setClock(0, t.adminToken);
      await t.refreshHealth();
      await t.refreshEvents();
      await t.refresh();
      t.toast('Demo clock back to real time.');
    } catch (e) {
      t.fail(e);
    } finally {
      setBusy(false);
    }
  };

  const maxBal = (insp?.cluster ?? []).reduce((m, n) => {
    const v = toBigInt(n.localBalanceShannons) + toBigInt(n.remoteBalanceShannons);
    return v > m ? v : m;
  }, 1n);

  const txs: Array<{ label: string; hash: string }> = [];
  if (ev?.ckbCreateTxHash) txs.push({ label: 'Event anchored', hash: ev.ckbCreateTxHash });
  if (ev?.ckbSettleTxHash) txs.push({ label: 'Settlement proof', hash: ev.ckbSettleTxHash });

  return (
    <>
      <div className={`scrim${open ? ' on' : ''}`} onClick={close} aria-hidden="true" />
      <aside
        id="drawer"
        className={`drawer${open ? ' on' : ''}`}
        aria-label="Inspector"
        inert={!open}
        data-testid="inspector"
      >
        <div className="dh">
          <h2>Inspector</h2>
          <button className="tlink" onClick={close} ref={closeBtn}>
            Close
          </button>
        </div>

        <section className="dsec">
          <h3>Rails</h3>
          <div className="kv">
            <span className="k">Payments</span>
            <span className="v">{insp ? `${MODE_TEXT[insp.fiberMode]}, ${insp.fiberCurrency}` : 'Loading'}</span>
          </div>
          <div className="kv">
            <span className="k">Ledger</span>
            <span className="v">{insp ? MODE_TEXT[insp.ckbMode] : 'Loading'}</span>
          </div>
          {insp?.ckb && (
            <>
              <div className="kv">
                <span className="k">Contract code hash</span>
                <span className="v hash" title={insp.ckb.contractCodeHash}>
                  {shortHash(insp.ckb.contractCodeHash, 10, 8)}
                </span>
              </div>
              <div className="kv">
                <span className="k">Contract</span>
                <span className="v">{insp.ckb.contractDeployed ? 'Deployed' : 'Not deployed, proofs kept locally'}</span>
              </div>
              {insp.ckb.tipBlockNumber && (
                <div className="kv">
                  <span className="k">Tip block</span>
                  <span className="v num">{Number(insp.ckb.tipBlockNumber).toLocaleString('en-US')}</span>
                </div>
              )}
            </>
          )}
          <div className="kv">
            <span className="k">Events</span>
            <span className="v num">
              {insp ? `${insp.eventsCount} created, ${insp.settledEventsCount} settled` : ''}
            </span>
          </div>
        </section>

        {ev && (
          <section className="dsec">
            <h3>{ev.title}</h3>
            <div className="kv">
              <span className="k">Status</span>
              <span className="v">{ev.status}</span>
            </div>
            <div className="kv">
              <span className="k">Anchor</span>
              <span className="v">{ev.anchorStatus}</span>
            </div>
            {ev.attendanceMerkleRoot && (
              <div className="kv">
                <span className="k">Attendance root</span>
                <span className="v hash" title={ev.attendanceMerkleRoot}>
                  {shortHash(ev.attendanceMerkleRoot, 10, 8)}
                </span>
              </div>
            )}
            {txs.map((x) =>
              testnet ? (
                <a key={x.hash} className="lnk" href={`${EXPLORER}${x.hash}`} target="_blank" rel="noopener noreferrer">
                  <span>{x.label}</span>
                  <span className="hash">{shortHash(x.hash, 8, 6)}</span>
                </a>
              ) : (
                <div key={x.hash} className="kv">
                  <span className="k">{x.label}</span>
                  <span className="v hash">{shortHash(x.hash, 8, 6)}</span>
                </div>
              ),
            )}
          </section>
        )}

        <section className="dsec">
          <h3>Channels</h3>
          {(insp?.cluster ?? []).map((n) => {
            const local = toBigInt(n.localBalanceShannons);
            const held = toBigInt(n.pendingHoldShannons);
            return (
              <div className="chan" key={n.nodeId} data-testid="channel">
                <div className="t">
                  <span>
                    {n.name} <span className="faint">{n.role}</span>
                  </span>
                  <span className="num">
                    {formatCkb(local)} CKB{held > 0n ? `, ${formatCkb(held)} held` : ''}
                  </span>
                </div>
                <div className="bar">
                  <i style={{ width: `${Math.max(2, shannonRatio(local, maxBal) * 100)}%` }} />
                </div>
              </div>
            );
          })}
          {insp && insp.cluster.length === 0 && <p className="meta small">No channels reported.</p>}
        </section>

        <section className="dsec">
          <h3>Live telemetry</h3>
          <div className="log" data-testid="telemetry-log">
            {t.telemetry.slice(0, 40).map((x) => (
              <div key={`${x.seq ?? ''}:${x.id}`}>
                <span>{x.summary}</span>
                <span className="num">{formatTime(x.timestamp)}</span>
              </div>
            ))}
            {t.telemetry.length === 0 && <p className="meta small">Nothing yet. Actions appear here as they happen.</p>}
          </div>
        </section>

        {t.health?.demoMode && (
          <section className="dsec">
            <h3>Demo controls</h3>
            {t.adminToken ? (
              <>
                <div className="kv">
                  <span className="k">Admin token</span>
                  <span className="v">
                    <button className="tlink small" onClick={() => t.setAdminToken(null)}>
                      Forget
                    </button>
                  </span>
                </div>
                <div className="kv">
                  <span className="k">Clock</span>
                  <span className="v">
                    {offset === 0 ? (
                      'Real time'
                    ) : (
                      <button className="tlink small" onClick={() => void resetClock()} disabled={busy}>
                        Ahead {Math.round(offset / 60_000)} min, reset
                      </button>
                    )}
                  </span>
                </div>
              </>
            ) : (
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (tokenVal.trim()) t.setAdminToken(tokenVal.trim());
                  setTokenVal('');
                }}
              >
                <input
                  className="field mono"
                  type="password"
                  placeholder="Demo admin token"
                  value={tokenVal}
                  onChange={(e) => setTokenVal(e.target.value)}
                  aria-label="Demo admin token"
                />
                <button className="btn small ghost" type="submit">
                  Save
                </button>
              </form>
            )}
          </section>
        )}

        {ev && t.eventKeys(ev.id).kioskToken && (
          <section className="dsec">
            <h3>Door device</h3>
            <div className="kv">
              <span className="k">Kiosk key</span>
              <span className="v">
                <CopyText value={t.eventKeys(ev.id).kioskToken!} label="Copy" />
              </span>
            </div>
          </section>
        )}
      </aside>
    </>
  );
}
