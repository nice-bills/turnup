import { useCallback, useEffect, useState } from 'react';
import { useTurnup } from '../app/store';
import { api, type AttendanceProofResult, type ReputationRecord, type EventDetails } from '../lib/api';
import { ckbLabel, computeTier, formatDateTime, shortHash, toBigInt } from '../lib/format';
import type { PassportCell } from '../membrane/scene';

const EXPLORER = 'https://pudge.explorer.nervos.org/transaction/';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type Outcome = PassportCell['events'][number]['outcome'];

export interface HistoryItem {
  eventId: string;
  title: string;
  startsAt: number;
  rsvpId: string;
  outcome: Outcome;
  settled: boolean;
  settleTx: string | null;
}

export interface PassportData {
  loading: boolean;
  rep: ReputationRecord | null;
  items: HistoryItem[];
  groups: PassportCell[];
}

function outcomeOf(status: string): Outcome {
  if (status === 'checked_in') return 'came';
  if (status === 'no_show_settled') return 'missed';
  if (status === 'cancelled_early' || status === 'expired') return 'released';
  if (status === 'waitlisted') return 'upcoming';
  return 'held';
}

export function groupHistory(items: HistoryItem[]): PassportCell[] {
  const sorted = [...items].sort((a, b) => a.startsAt - b.startsAt);
  const monthKey = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${d.getMonth()}`;
  };
  const months = new Set(sorted.map((i) => monthKey(i.startsAt)));
  const cell = (label: string, list: HistoryItem[]): PassportCell => ({
    label,
    came: list.filter((i) => i.outcome === 'came').length,
    total: list.filter((i) => i.outcome === 'came' || i.outcome === 'missed').length,
    events: list.map((i) => ({ title: i.title, outcome: i.outcome })),
  });
  if (sorted.length === 0) return [{ label: 'Next', came: 0, total: 0, events: [] }];
  if (months.size >= 3) {
    const out: PassportCell[] = [];
    for (const k of months) {
      const list = sorted.filter((i) => monthKey(i.startsAt) === k);
      const m = Number(k.split('-')[1]);
      out.push(cell(MONTHS[m] ?? k, list));
    }
    return out;
  }
  return sorted.slice(-14).map((i) => {
    const d = new Date(i.startsAt);
    return cell(`${d.getDate()} ${MONTHS[d.getMonth()] ?? ''}`.trim(), [i]);
  });
}

export function usePassportHistory(enabled: boolean): PassportData {
  const t = useTurnup();
  const pubkey = t.persona?.pubkey ?? null;
  const [state, setState] = useState<PassportData>({ loading: false, rep: null, items: [], groups: groupHistory([]) });
  const eventsSig = t.events.map((e) => `${e.id}:${e.status}`).join(',');
  const repSig = t.reputationFor(pubkey)?.updatedAt ?? 0;

  useEffect(() => {
    if (!enabled || !pubkey) return;
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    void (async () => {
      const pk = pubkey.toLowerCase();
      let rep: ReputationRecord | null = null;
      try {
        rep = (await api.reputation(pubkey)).reputation;
      } catch {
        rep = null;
      }
      const recent = t.events.slice(0, 30);
      const all = await Promise.all(
        recent.map((e) => api.getEvent(e.id).catch(() => null as EventDetails | null)),
      );
      const items: HistoryItem[] = [];
      for (const d of all) {
        if (!d) continue;
        const mine = d.rsvps.filter((g) => g.attendeePubkey.toLowerCase() === pk);
        const g = mine.find((x) => x.status !== 'cancelled_early' && x.status !== 'expired') ?? mine[mine.length - 1];
        if (!g) continue;
        items.push({
          eventId: d.event.id,
          title: d.event.title,
          startsAt: d.event.startsAt,
          rsvpId: g.id,
          outcome: outcomeOf(g.status),
          settled: d.event.status === 'settled',
          settleTx: d.event.ckbSettleTxHash,
        });
      }
      if (alive) setState({ loading: false, rep, items, groups: groupHistory(items) });
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, pubkey, eventsSig, repSig]);

  return state;
}

export function PassportPane({
  data,
  selected,
  setSelected,
}: {
  data: PassportData;
  selected: number | null;
  setSelected: (i: number | null) => void;
}) {
  const t = useTurnup();
  const rep = data.rep;
  const attended = rep?.attendedCount ?? 0;
  const missed = rep?.noShowCount ?? 0;
  const total = attended + missed;
  const tier = computeTier(attended, missed);
  const baseStake = toBigInt(t.details?.event.stakeShannons ?? '500000000');
  const testnet = t.health?.ckbMode === 'testnet';

  const hl = total === 0 ? 'No shows on record yet' : `Showed up ${attended} of ${total} time${total === 1 ? '' : 's'}`;
  const sub =
    total === 0
      ? 'Come to your first event and your score starts here. Everyone starts on the standard hold.'
      : tier.tier === 'vip'
        ? `${tier.reliabilityScore}%. You no longer need to hold anything.`
        : tier.tier === 'flaker'
          ? `${tier.reliabilityScore}%. Your holds are doubled until you climb back over 60%.`
          : `${tier.reliabilityScore}%. Reach 90% across 5 shows and your holds drop to nothing.`;
  const toVip = Math.max(0, 5 - attended);

  const sel = selected !== null ? data.groups[selected] : null;
  const note = sel
    ? `${sel.label}: ${sel.events.map((e) => `${e.title}, ${OUTCOME_TEXT[e.outcome]}`).join(' · ') || 'nothing yet'}`
    : data.groups.length > 1
      ? 'Tap a cell to see the events in it.'
      : '';

  return (
    <div className="pane">
      <div className="lead">
        <div className="title">Your Show-Up Score</div>
        <div className="meta">
          {t.persona?.name ?? 'You'} · every event that used Turnup
        </div>
        <h1 className="hl" data-testid="passport-hl">
          {hl}
        </h1>
        <p className="sub">{sub}</p>
        {tier.tier !== 'vip' && total > 0 && (
          <div className="progress" aria-label="Progress toward no-hold seats">
            <div className="progress-bar">
              <i style={{ width: `${Math.min(100, (attended / 5) * 100 * Math.min(1, tier.reliabilityScore / 90))}%` }} />
            </div>
            <span className="meta small num">
              {toVip > 0 ? `${toVip} more show${toVip === 1 ? '' : 's'} toward no-hold seats` : 'Lift your score to 90% for no-hold seats'}
            </span>
          </div>
        )}
      </div>
      <div className="list">
        <div className="lh">
          <span>What you put on hold</span>
          <span>Score</span>
        </div>
        <TierRow me={tier.tier === 'vip'} l="Nothing" r="90% and up, 5+ shows" />
        <TierRow me={tier.tier === 'standard'} l={ckbLabel(baseStake)} r="Most people" />
        <TierRow me={tier.tier === 'flaker'} l={ckbLabel(baseStake * 2n)} r="Under 60%" />
        {note && <p className="month-note">{note}</p>}

        {rep && (rep.ckbReputationTxHash || toBigInt(rep.totalEarnedShannons) > 0n) && (
          <div className="facts">
            {toBigInt(rep.totalEarnedShannons) > 0n && (
              <div className="kv">
                <span className="k">Earned from no-shows</span>
                <span className="v num plus">+{ckbLabel(rep.totalEarnedShannons)}</span>
              </div>
            )}
            {rep.ckbReputationTxHash && (
              <div className="kv">
                <span className="k">Score record</span>
                {testnet ? (
                  <a className="v tlink" href={`${EXPLORER}${rep.ckbReputationTxHash}`} target="_blank" rel="noopener noreferrer">
                    Verify on CKB
                  </a>
                ) : (
                  <span className="v muted">Saved on the local demo ledger</span>
                )}
              </div>
            )}
          </div>
        )}

        <ProofList items={data.items.filter((i) => i.settled)} />
      </div>
    </div>
  );
}

const OUTCOME_TEXT: Record<Outcome, string> = {
  came: 'came',
  missed: 'missed',
  held: 'seat held',
  upcoming: 'waitlist',
  released: 'released',
};

function TierRow({ me, l, r }: { me: boolean; l: string; r: string }) {
  return (
    <div className={`tier${me ? ' me' : ''}`}>
      <span className="l">{l}</span>
      <span className="r">{me ? `You, ${r.charAt(0).toLowerCase()}${r.slice(1)}` : r}</span>
    </div>
  );
}

function ProofList({ items }: { items: HistoryItem[] }) {
  const t = useTurnup();
  const [open, setOpen] = useState<string | null>(null);
  const [proofs, setProofs] = useState<Record<string, AttendanceProofResult | 'error'>>({});
  const testnet = t.health?.ckbMode === 'testnet';
  const load = useCallback(async (it: HistoryItem) => {
    setOpen((cur) => (cur === it.eventId ? null : it.eventId));
    try {
      const p = await api.proof(it.eventId, it.rsvpId);
      setProofs((s) => ({ ...s, [it.eventId]: p }));
    } catch {
      setProofs((s) => ({ ...s, [it.eventId]: 'error' }));
    }
  }, []);
  if (items.length === 0) return null;
  return (
    <div className="proofs">
      <div className="lh">
        <span>Attendance proofs</span>
        <span>{items.length}</span>
      </div>
      {items
        .slice()
        .reverse()
        .map((it) => {
          const p = proofs[it.eventId];
          const isOpen = open === it.eventId;
          return (
            <div key={it.eventId}>
              <button className={`row${isOpen ? ' sel' : ''}`} onClick={() => void load(it)} aria-expanded={isOpen} data-testid="proof-row">
                <span className="nm">{it.title}</span>
                <span className="st">{OUTCOME_TEXT[it.outcome]}</span>
                <span className="am small">{isOpen ? 'Hide' : 'Verify'}</span>
              </button>
              <div className={`detail${isOpen ? ' open' : ''}`}>
                <div>
                  {p === 'error' ? (
                    <p>Proof is not available for this event.</p>
                  ) : p ? (
                    <div className="proof" data-testid="proof-detail">
                      <p className={p.verified ? 'ok' : 'err'}>
                        {p.verified
                          ? `Verified. Your ${it.outcome === 'came' ? 'attendance' : 'no-show'} is entry ${p.proof.index + 1} of ${p.proof.totalLeaves} in the event's published record.`
                          : 'This proof does not match the published root.'}
                      </p>
                      <div className="kv">
                        <span className="k">Root</span>
                        <span className="v hash">{shortHash(p.merkleRoot, 10, 8)}</span>
                      </div>
                      <div className="kv">
                        <span className="k">Leaf</span>
                        <span className="v hash">{shortHash(p.proof.leafHash, 10, 8)}</span>
                      </div>
                      <div className="kv">
                        <span className="k">Path</span>
                        <span className="v num">{p.proof.steps.length} hashes</span>
                      </div>
                      {it.settleTx && testnet && (
                        <a className="tlink small" href={`${EXPLORER}${it.settleTx}`} target="_blank" rel="noopener noreferrer">
                          See the root on CKB
                        </a>
                      )}
                      <p className="meta small">{formatDateTime(it.startsAt)}</p>
                    </div>
                  ) : (
                    <p>Checking</p>
                  )}
                </div>
              </div>
            </div>
          );
        })}
    </div>
  );
}
