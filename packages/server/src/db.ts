import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type {
  Hex,
  PayoutRecord,
  ReputationRecord,
  RsvpRecord,
  RsvpStatus,
  TelemetryEvent,
  TurnupEvent,
} from '@turnup/shared';

type Row = Record<string, unknown>;
type Kind = 's' | 'ns' | 'n' | 'nn' | 'b';
type ColTuple<T> = readonly [key: keyof T & string, kind: Kind, fallback?: string | number, lower?: boolean];

const toSnake = (k: string): string => k.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);

const TABLES = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
  venue TEXT NOT NULL, host_id TEXT NOT NULL, host_name TEXT NOT NULL, host_pubkey TEXT NOT NULL,
  capacity INTEGER NOT NULL, stake_shannons TEXT NOT NULL,
  sponsor_pool_shannons TEXT NOT NULL DEFAULT '0', sponsor_funded_shannons TEXT NOT NULL DEFAULT '0',
  sponsor_invoice_address TEXT, sponsor_payment_hash TEXT, split_mode TEXT NOT NULL,
  status TEXT NOT NULL, settlement_phase TEXT NOT NULL DEFAULT 'idle',
  anchor_status TEXT NOT NULL DEFAULT 'anchored', starts_at INTEGER NOT NULL,
  checkin_cutoff_at INTEGER NOT NULL, early_cancel_deadline_at INTEGER NOT NULL,
  qr_secret TEXT NOT NULL, host_token_hash TEXT NOT NULL DEFAULT '',
  kiosk_token_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, settled_at INTEGER,
  ckb_create_tx_hash TEXT, ckb_settle_tx_hash TEXT, attendance_merkle_root TEXT,
  total_forfeited_shannons TEXT NOT NULL DEFAULT '0',
  total_distributed_shannons TEXT NOT NULL DEFAULT '0',
  protocol_fee_shannons TEXT NOT NULL DEFAULT '0'
);
CREATE TABLE IF NOT EXISTS rsvps (
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  attendee_id TEXT NOT NULL, attendee_name TEXT NOT NULL, attendee_pubkey TEXT NOT NULL,
  attendee_ckb_address TEXT NOT NULL, status TEXT NOT NULL, reputation_tier TEXT NOT NULL,
  stake_multiplier INTEGER NOT NULL, required_stake_shannons TEXT NOT NULL,
  rsvp_secret_hash TEXT NOT NULL DEFAULT '', hold_deadline_at INTEGER, payment_hash TEXT,
  payment_preimage TEXT, invoice_address TEXT, invoice_status TEXT, hold_locked_at INTEGER,
  checked_in_at INTEGER, checkin_receipt_sig TEXT, settled_at INTEGER,
  payout_received_shannons TEXT NOT NULL DEFAULT '0', payout_payment_hash TEXT,
  waitlist_position INTEGER, reputation_applied INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL, recipient_name TEXT NOT NULL, recipient_pubkey TEXT NOT NULL,
  reason TEXT NOT NULL, amount_shannons TEXT NOT NULL, payment_hash TEXT, status TEXT NOT NULL,
  fee_shannons TEXT NOT NULL DEFAULT '0', latency_ms INTEGER, error TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reputation (
  attendee_pubkey TEXT PRIMARY KEY, attendee_id TEXT NOT NULL, attendee_name TEXT NOT NULL,
  attended_count INTEGER NOT NULL DEFAULT 0, no_show_count INTEGER NOT NULL DEFAULT 0,
  early_cancel_count INTEGER NOT NULL DEFAULT 0, total_earned_shannons TEXT NOT NULL DEFAULT '0',
  total_forfeited_shannons TEXT NOT NULL DEFAULT '0', reliability_score INTEGER NOT NULL DEFAULT 100,
  tier TEXT NOT NULL DEFAULT 'standard', stake_multiplier INTEGER NOT NULL DEFAULT 1,
  ckb_reputation_tx_hash TEXT, identity_token_hash TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS telemetry (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, timestamp INTEGER NOT NULL,
  event_id TEXT, kind TEXT NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_state (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
);
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_rsvps_event ON rsvps(event_id);
CREATE INDEX IF NOT EXISTS idx_rsvps_attendee ON rsvps(attendee_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rsvps_active_pubkey
  ON rsvps(event_id, attendee_pubkey)
  WHERE status IN ('pending_hold','held','vip_confirmed','checked_in','waitlisted');
CREATE INDEX IF NOT EXISTS idx_payouts_event ON payouts(event_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payouts_idempotent
  ON payouts(event_id, recipient_pubkey, reason);
CREATE INDEX IF NOT EXISTS idx_reputation_attendee ON reputation(attendee_id);
CREATE INDEX IF NOT EXISTS idx_telemetry_seq ON telemetry(seq);
CREATE INDEX IF NOT EXISTS idx_telemetry_event ON telemetry(event_id, seq);
`;

const EVENT_COLS: readonly ColTuple<TurnupEvent>[] = [
  ['id', 's'], ['slug', 's'], ['title', 's'], ['description', 's'], ['venue', 's'],
  ['hostId', 's'], ['hostName', 's'], ['hostPubkey', 's'], ['capacity', 'n'],
  ['stakeShannons', 's'], ['sponsorPoolShannons', 's'], ['sponsorFundedShannons', 's', '0'],
  ['sponsorInvoiceAddress', 'ns'], ['sponsorPaymentHash', 'ns'], ['splitMode', 's'],
  ['status', 's'], ['settlementPhase', 's', 'idle'], ['anchorStatus', 's', 'anchored'],
  ['startsAt', 'n'], ['checkinCutoffAt', 'n'], ['earlyCancelDeadlineAt', 'n'],
  ['qrSecret', 's'], ['hostTokenHash', 's', ''], ['kioskTokenHash', 's', ''],
  ['createdAt', 'n'], ['settledAt', 'nn'], ['ckbCreateTxHash', 'ns'], ['ckbSettleTxHash', 'ns'],
  ['attendanceMerkleRoot', 'ns'], ['totalForfeitedShannons', 's'],
  ['totalDistributedShannons', 's'], ['protocolFeeShannons', 's'],
];

const RSVP_COLS: readonly ColTuple<RsvpRecord>[] = [
  ['id', 's'], ['eventId', 's'], ['attendeeId', 's'], ['attendeeName', 's'],
  ['attendeePubkey', 's'], ['attendeeCkbAddress', 's'], ['status', 's'], ['reputationTier', 's'],
  ['stakeMultiplier', 'n'], ['requiredStakeShannons', 's'], ['rsvpSecretHash', 's', ''],
  ['holdDeadlineAt', 'nn'], ['paymentHash', 'ns'], ['paymentPreimage', 'ns'],
  ['invoiceAddress', 'ns'], ['invoiceStatus', 'ns'], ['holdLockedAt', 'nn'],
  ['checkedInAt', 'nn'], ['checkinReceiptSig', 'ns'], ['settledAt', 'nn'],
  ['payoutReceivedShannons', 's'], ['payoutPaymentHash', 'ns'], ['waitlistPosition', 'nn'],
  ['reputationApplied', 'b', 0], ['createdAt', 'n'], ['updatedAt', 'n'],
];

const PAYOUT_COLS: readonly ColTuple<PayoutRecord>[] = [
  ['id', 's'], ['eventId', 's'], ['recipientId', 's'], ['recipientName', 's'],
  ['recipientPubkey', 's', undefined, true], ['reason', 's'], ['amountShannons', 's'],
  ['paymentHash', 'ns'], ['status', 's'], ['feeShannons', 's'], ['latencyMs', 'nn'],
  ['error', 'ns'], ['createdAt', 'n'],
];

const REPUTATION_COLS: readonly ColTuple<ReputationRecord>[] = [
  ['attendeePubkey', 's', undefined, true], ['attendeeId', 's'], ['attendeeName', 's'],
  ['attendedCount', 'n'], ['noShowCount', 'n'], ['earlyCancelCount', 'n'],
  ['totalEarnedShannons', 's'], ['totalForfeitedShannons', 's'], ['reliabilityScore', 'n'],
  ['tier', 's'], ['stakeMultiplier', 'n'], ['ckbReputationTxHash', 'ns'], ['updatedAt', 'n'],
];

const RSVP_PATCH_COL = new Map<string, string>(
  RSVP_COLS.filter(([k]) => k !== 'id' && k !== 'eventId' && k !== 'createdAt').map(([k]) => [k, toSnake(k)]),
);

const MIGRATION_COLS: ReadonlyArray<[string, string, string]> = [
  ['events', 'sponsor_funded_shannons', "sponsor_funded_shannons TEXT NOT NULL DEFAULT '0'"],
  ['events', 'sponsor_invoice_address', 'sponsor_invoice_address TEXT'],
  ['events', 'sponsor_payment_hash', 'sponsor_payment_hash TEXT'],
  ['events', 'settlement_phase', "settlement_phase TEXT NOT NULL DEFAULT 'idle'"],
  ['events', 'anchor_status', "anchor_status TEXT NOT NULL DEFAULT 'anchored'"],
  ['events', 'host_token_hash', "host_token_hash TEXT NOT NULL DEFAULT ''"],
  ['events', 'kiosk_token_hash', "kiosk_token_hash TEXT NOT NULL DEFAULT ''"],
  ['rsvps', 'rsvp_secret_hash', "rsvp_secret_hash TEXT NOT NULL DEFAULT ''"],
  ['rsvps', 'hold_deadline_at', 'hold_deadline_at INTEGER'],
  ['rsvps', 'reputation_applied', 'reputation_applied INTEGER NOT NULL DEFAULT 0'],
  ['reputation', 'identity_token_hash', 'identity_token_hash TEXT'],
];

function decodeCell(raw: unknown, kind: Kind, fallback?: string | number): unknown {
  const val = raw === null || raw === undefined ? fallback : raw;
  if (kind === 's') return typeof val === 'string' ? val : String(val ?? '');
  if (kind === 'ns') return typeof val === 'string' ? val : null;
  if (kind === 'n') return typeof val === 'number' ? val : Number(val ?? 0);
  if (kind === 'nn') return val === null || val === undefined ? null : Number(val);
  return Boolean(typeof val === 'number' ? val : Number(val ?? 0));
}

function encodeCell(raw: unknown, kind: Kind, lower?: boolean): SQLInputValue {
  if (kind === 'b') return raw ? 1 : 0;
  if (raw === null || raw === undefined) return null;
  return (lower && typeof raw === 'string' ? raw.toLowerCase() : raw) as SQLInputValue;
}

interface TableRepo<T> {
  save(record: T): void;
  map(row: Row): T;
}

function createRepo<T>(
  db: DatabaseSync,
  table: string,
  pkCol: string,
  cols: readonly ColTuple<T>[],
): TableRepo<T> {
  const colNames = cols.map(([k]) => toSnake(k));
  const placeholders = colNames.map(() => '?').join(', ');
  const updates = colNames.filter((c) => c !== pkCol).map((c) => `${c} = excluded.${c}`).join(', ');
  const stmt: StatementSync = db.prepare(
    `INSERT INTO ${table} (${colNames.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${pkCol}) DO UPDATE SET ${updates}`,
  );
  return {
    save(record: T): void {
      stmt.run(...cols.map(([k, kind, , lower]) => encodeCell(record[k], kind, lower)));
    },
    map(row: Row): T {
      const out: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) {
        const [k, kind, fb] = cols[i]!;
        out[k] = decodeCell(row[colNames[i]!], kind, fb);
      }
      return out as T;
    },
  };
}

function mapTelemetry(row: Row): TelemetryEvent {
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(row.data ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }
  return {
    ...(row.seq !== undefined ? { seq: Number(row.seq) } : {}),
    id: String(row.id ?? ''),
    timestamp: Number(row.timestamp ?? 0),
    eventId: typeof row.event_id === 'string' ? row.event_id : null,
    kind: String(row.kind ?? '') as TelemetryEvent['kind'],
    summary: String(row.summary ?? ''),
    data,
  };
}

export class TurnupDatabase {
  private readonly db: DatabaseSync;
  private readonly eventsRepo: TableRepo<TurnupEvent>;
  private readonly rsvpsRepo: TableRepo<RsvpRecord>;
  private readonly payoutsRepo: TableRepo<PayoutRecord>;
  private readonly repRepo: TableRepo<ReputationRecord>;
  private txDepth = 0;
  private closed = false;

  constructor(filePath = ':memory:') {
    if (filePath !== ':memory:' && !filePath.startsWith('file:')) {
      mkdirSync(dirname(resolve(filePath)), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(TABLES);
    this.migrate();
    this.db.exec(INDEXES);
    this.eventsRepo = createRepo(this.db, 'events', 'id', EVENT_COLS);
    this.rsvpsRepo = createRepo(this.db, 'rsvps', 'id', RSVP_COLS);
    this.payoutsRepo = createRepo(this.db, 'payouts', 'id', PAYOUT_COLS);
    this.repRepo = createRepo(this.db, 'reputation', 'attendee_pubkey', REPUTATION_COLS);
  }

  private migrate(): void {
    const repSql = String(
      (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='reputation'").get() as Row | undefined)?.sql ?? '',
    );
    if (repSql && !/attendee_pubkey\s+TEXT\s+PRIMARY\s+KEY/i.test(repSql)) {
      const cols = 'attendee_pubkey, attendee_id, attendee_name, attended_count, no_show_count, early_cancel_count, total_earned_shannons, total_forfeited_shannons, reliability_score, tier, stake_multiplier, ckb_reputation_tx_hash, updated_at';
      this.db.exec(`
        ALTER TABLE reputation RENAME TO reputation_legacy;
        CREATE TABLE reputation (
          attendee_pubkey TEXT PRIMARY KEY, attendee_id TEXT NOT NULL, attendee_name TEXT NOT NULL,
          attended_count INTEGER NOT NULL DEFAULT 0, no_show_count INTEGER NOT NULL DEFAULT 0,
          early_cancel_count INTEGER NOT NULL DEFAULT 0, total_earned_shannons TEXT NOT NULL DEFAULT '0',
          total_forfeited_shannons TEXT NOT NULL DEFAULT '0', reliability_score INTEGER NOT NULL DEFAULT 100,
          tier TEXT NOT NULL DEFAULT 'standard', stake_multiplier INTEGER NOT NULL DEFAULT 1,
          ckb_reputation_tx_hash TEXT, updated_at INTEGER NOT NULL
        );
        INSERT OR REPLACE INTO reputation (${cols})
        SELECT lower(attendee_pubkey), attendee_id, attendee_name, attended_count, no_show_count,
          early_cancel_count, total_earned_shannons, total_forfeited_shannons, reliability_score,
          tier, stake_multiplier, ckb_reputation_tx_hash, updated_at
        FROM reputation_legacy ORDER BY updated_at ASC;
        DROP TABLE reputation_legacy;
      `);
    }
    for (const [table, column, ddl] of MIGRATION_COLS) {
      const existing = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
      if (!existing.some((c) => String(c.name) === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    }
    const idxSql = String(
      (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_payouts_idempotent'").get() as Row | undefined)?.sql ?? '',
    );
    if (idxSql && !/recipient_pubkey/i.test(idxSql)) {
      this.db.exec('DROP INDEX idx_payouts_idempotent');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE;');
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  getRuntimeState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM runtime_state WHERE key = ?').get(key) as Row | undefined;
    return row ? String(row.value) : null;
  }

  setRuntimeState(key: string, value: string, updatedAt = Date.now()): void {
    this.db
      .prepare('INSERT INTO runtime_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, value, updatedAt);
  }

  saveEvent(event: TurnupEvent): void { this.eventsRepo.save(event); }
  getEvent(id: string): TurnupEvent | null {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Row | undefined;
    return row ? this.eventsRepo.map(row) : null;
  }
  listEvents(): TurnupEvent[] {
    return (this.db.prepare('SELECT * FROM events ORDER BY created_at DESC, rowid DESC').all() as Row[]).map((r) => this.eventsRepo.map(r));
  }

  saveRsvp(rsvp: RsvpRecord): void { this.rsvpsRepo.save(rsvp); }
  deleteRsvp(id: string): void { this.db.prepare('DELETE FROM rsvps WHERE id = ?').run(id); }
  getRsvp(id: string): RsvpRecord | null {
    const row = this.db.prepare('SELECT * FROM rsvps WHERE id = ?').get(id) as Row | undefined;
    return row ? this.rsvpsRepo.map(row) : null;
  }
  listRsvpsByEvent(eventId: string): RsvpRecord[] {
    return (this.db.prepare('SELECT * FROM rsvps WHERE event_id = ? ORDER BY created_at ASC, rowid ASC').all(eventId) as Row[]).map((r) => this.rsvpsRepo.map(r));
  }

  updateRsvpStatusIf(
    id: string,
    expectedStatus: RsvpStatus,
    patch: Partial<Omit<RsvpRecord, 'id' | 'eventId' | 'createdAt'>>,
  ): boolean {
    return this.transaction(() => {
      const current = this.getRsvp(id);
      if (!current || current.status !== expectedStatus) return false;
      const merged: RsvpRecord = { ...current, ...patch, updatedAt: patch.updatedAt ?? current.updatedAt };
      const sets: string[] = [];
      const values: SQLInputValue[] = [];
      for (const key of Object.keys(patch)) {
        const col = RSVP_PATCH_COL.get(key);
        if (!col) continue;
        const val = merged[key as keyof RsvpRecord];
        sets.push(`${col} = ?`);
        values.push(typeof val === 'boolean' ? (val ? 1 : 0) : ((val ?? null) as SQLInputValue));
      }
      if (!sets.some((s) => s.startsWith('updated_at ='))) {
        sets.push('updated_at = ?');
        values.push(merged.updatedAt);
      }
      if (sets.length === 0) return true;
      return Number(
        this.db.prepare(`UPDATE rsvps SET ${sets.join(', ')} WHERE id = ? AND status = ?`).run(...values, id, expectedStatus).changes,
      ) === 1;
    });
  }

  savePayout(payout: PayoutRecord): void { this.payoutsRepo.save(payout); }
  getPayout(id: string): PayoutRecord | null {
    const row = this.db.prepare('SELECT * FROM payouts WHERE id = ?').get(id) as Row | undefined;
    return row ? this.payoutsRepo.map(row) : null;
  }
  listPayoutsByEvent(eventId: string): PayoutRecord[] {
    return (this.db.prepare('SELECT * FROM payouts WHERE event_id = ? ORDER BY created_at ASC, rowid ASC').all(eventId) as Row[]).map((r) => this.payoutsRepo.map(r));
  }

  saveReputation(record: ReputationRecord): void { this.repRepo.save(record); }
  getReputation(attendeePubkey: string): ReputationRecord | null {
    const row = this.db.prepare('SELECT * FROM reputation WHERE attendee_pubkey = ?').get(attendeePubkey.toLowerCase()) as Row | undefined;
    return row ? this.repRepo.map(row) : null;
  }
  getReputationByAttendeeId(attendeeId: string): ReputationRecord | null {
    const row = this.db.prepare('SELECT * FROM reputation WHERE attendee_id = ? ORDER BY updated_at DESC LIMIT 1').get(attendeeId) as Row | undefined;
    return row ? this.repRepo.map(row) : null;
  }
  getIdentityTokenHash(attendeePubkey: string): Hex | null {
    const row = this.db.prepare('SELECT identity_token_hash FROM reputation WHERE attendee_pubkey = ?').get(attendeePubkey.toLowerCase()) as Row | undefined;
    return row && typeof row.identity_token_hash === 'string' ? (row.identity_token_hash as Hex) : null;
  }
  setIdentityTokenHash(attendeePubkey: string, tokenHash: Hex): void {
    this.db.prepare('UPDATE reputation SET identity_token_hash = ? WHERE attendee_pubkey = ?').run(tokenHash, attendeePubkey.toLowerCase());
  }
  updateReputationTxHash(attendeePubkey: string, txHash: Hex, updatedAt: number): void {
    this.db.prepare('UPDATE reputation SET ckb_reputation_tx_hash = ?, updated_at = ? WHERE attendee_pubkey = ?').run(txHash, updatedAt, attendeePubkey.toLowerCase());
  }
  listReputation(): ReputationRecord[] {
    return (this.db.prepare('SELECT * FROM reputation ORDER BY attended_count DESC, attendee_pubkey ASC').all() as Row[]).map((r) => this.repRepo.map(r));
  }

  insertTelemetry(event: TelemetryEvent): number {
    return Number(
      this.db
        .prepare('INSERT INTO telemetry (id, timestamp, event_id, kind, summary, data) VALUES (?, ?, ?, ?, ?, ?)')
        .run(event.id, event.timestamp, event.eventId, event.kind, event.summary, JSON.stringify(event.data ?? {}))
        .lastInsertRowid,
    );
  }
  listRecentTelemetry(limit = 100, eventId?: string): TelemetryEvent[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = eventId
      ? (this.db.prepare('SELECT * FROM telemetry WHERE event_id = ? ORDER BY seq DESC LIMIT ?').all(eventId, safeLimit) as Row[])
      : (this.db.prepare('SELECT * FROM telemetry ORDER BY seq DESC LIMIT ?').all(safeLimit) as Row[]);
    return rows.reverse().map(mapTelemetry);
  }
  listTelemetrySinceSeq(lastSeq: number, eventId?: string, limit = 500): TelemetryEvent[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeSeq = Number.isFinite(lastSeq) ? Math.floor(lastSeq) : 0;
    const rows = eventId
      ? (this.db.prepare('SELECT * FROM telemetry WHERE seq > ? AND event_id = ? ORDER BY seq ASC LIMIT ?').all(safeSeq, eventId, safeLimit) as Row[])
      : (this.db.prepare('SELECT * FROM telemetry WHERE seq > ? ORDER BY seq ASC LIMIT ?').all(safeSeq, safeLimit) as Row[]);
    return rows.map(mapTelemetry);
  }
}
