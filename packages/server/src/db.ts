import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AnchorStatus,
  FiberInvoiceStatus,
  Hex,
  PayoutRecord,
  ReputationRecord,
  RsvpRecord,
  RsvpStatus,
  EventStatus,
  SettlementPhase,
  SplitMode,
  TelemetryEvent,
  TurnupEvent,
} from '@turnup/shared';

type Row = Record<string, unknown>;

const TABLES = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  venue TEXT NOT NULL,
  host_id TEXT NOT NULL,
  host_name TEXT NOT NULL,
  host_pubkey TEXT NOT NULL,
  capacity INTEGER NOT NULL,
  stake_shannons TEXT NOT NULL,
  sponsor_pool_shannons TEXT NOT NULL DEFAULT '0',
  sponsor_funded_shannons TEXT NOT NULL DEFAULT '0',
  sponsor_invoice_address TEXT,
  sponsor_payment_hash TEXT,
  split_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  settlement_phase TEXT NOT NULL DEFAULT 'idle',
  anchor_status TEXT NOT NULL DEFAULT 'anchored',
  starts_at INTEGER NOT NULL,
  checkin_cutoff_at INTEGER NOT NULL,
  early_cancel_deadline_at INTEGER NOT NULL,
  qr_secret TEXT NOT NULL,
  host_token_hash TEXT NOT NULL DEFAULT '',
  kiosk_token_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  ckb_create_tx_hash TEXT,
  ckb_settle_tx_hash TEXT,
  attendance_merkle_root TEXT,
  total_forfeited_shannons TEXT NOT NULL DEFAULT '0',
  total_distributed_shannons TEXT NOT NULL DEFAULT '0',
  protocol_fee_shannons TEXT NOT NULL DEFAULT '0'
);

CREATE TABLE IF NOT EXISTS rsvps (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  attendee_id TEXT NOT NULL,
  attendee_name TEXT NOT NULL,
  attendee_pubkey TEXT NOT NULL,
  attendee_ckb_address TEXT NOT NULL,
  status TEXT NOT NULL,
  reputation_tier TEXT NOT NULL,
  stake_multiplier INTEGER NOT NULL,
  required_stake_shannons TEXT NOT NULL,
  rsvp_secret_hash TEXT NOT NULL DEFAULT '',
  hold_deadline_at INTEGER,
  payment_hash TEXT,
  payment_preimage TEXT,
  invoice_address TEXT,
  invoice_status TEXT,
  hold_locked_at INTEGER,
  checked_in_at INTEGER,
  checkin_receipt_sig TEXT,
  settled_at INTEGER,
  payout_received_shannons TEXT NOT NULL DEFAULT '0',
  payout_payment_hash TEXT,
  waitlist_position INTEGER,
  reputation_applied INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL,
  recipient_name TEXT NOT NULL,
  recipient_pubkey TEXT NOT NULL,
  reason TEXT NOT NULL,
  amount_shannons TEXT NOT NULL,
  payment_hash TEXT,
  status TEXT NOT NULL,
  fee_shannons TEXT NOT NULL DEFAULT '0',
  latency_ms INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reputation (
  attendee_pubkey TEXT PRIMARY KEY,
  attendee_id TEXT NOT NULL,
  attendee_name TEXT NOT NULL,
  attended_count INTEGER NOT NULL DEFAULT 0,
  no_show_count INTEGER NOT NULL DEFAULT 0,
  early_cancel_count INTEGER NOT NULL DEFAULT 0,
  total_earned_shannons TEXT NOT NULL DEFAULT '0',
  total_forfeited_shannons TEXT NOT NULL DEFAULT '0',
  reliability_score INTEGER NOT NULL DEFAULT 100,
  tier TEXT NOT NULL DEFAULT 'standard',
  stake_multiplier INTEGER NOT NULL DEFAULT 1,
  ckb_reputation_tx_hash TEXT,
  identity_token_hash TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  timestamp INTEGER NOT NULL,
  event_id TEXT,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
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
  ON payouts(event_id, recipient_id, reason);
CREATE INDEX IF NOT EXISTS idx_reputation_attendee ON reputation(attendee_id);
CREATE INDEX IF NOT EXISTS idx_telemetry_seq ON telemetry(seq);
CREATE INDEX IF NOT EXISTS idx_telemetry_event ON telemetry(event_id, seq);
`;

function asString(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function mapEvent(row: Row): TurnupEvent {
  return {
    id: asString(row.id),
    slug: asString(row.slug),
    title: asString(row.title),
    description: asString(row.description),
    venue: asString(row.venue),
    hostId: asString(row.host_id),
    hostName: asString(row.host_name),
    hostPubkey: asString(row.host_pubkey) as Hex,
    capacity: asNumber(row.capacity),
    stakeShannons: asString(row.stake_shannons),
    sponsorPoolShannons: asString(row.sponsor_pool_shannons),
    sponsorFundedShannons: asString(row.sponsor_funded_shannons ?? '0'),
    sponsorInvoiceAddress: asNullableString(row.sponsor_invoice_address),
    sponsorPaymentHash: asNullableString(row.sponsor_payment_hash) as Hex | null,
    splitMode: asString(row.split_mode) as SplitMode,
    status: asString(row.status) as EventStatus,
    settlementPhase: asString(row.settlement_phase ?? 'idle') as SettlementPhase,
    anchorStatus: asString(row.anchor_status ?? 'anchored') as AnchorStatus,
    startsAt: asNumber(row.starts_at),
    checkinCutoffAt: asNumber(row.checkin_cutoff_at),
    earlyCancelDeadlineAt: asNumber(row.early_cancel_deadline_at),
    qrSecret: asString(row.qr_secret),
    hostTokenHash: asString(row.host_token_hash ?? '') as Hex,
    kioskTokenHash: asString(row.kiosk_token_hash ?? '') as Hex,
    createdAt: asNumber(row.created_at),
    settledAt: asNullableNumber(row.settled_at),
    ckbCreateTxHash: asNullableString(row.ckb_create_tx_hash) as Hex | null,
    ckbSettleTxHash: asNullableString(row.ckb_settle_tx_hash) as Hex | null,
    attendanceMerkleRoot: asNullableString(row.attendance_merkle_root) as Hex | null,
    totalForfeitedShannons: asString(row.total_forfeited_shannons),
    totalDistributedShannons: asString(row.total_distributed_shannons),
    protocolFeeShannons: asString(row.protocol_fee_shannons),
  };
}

function mapRsvp(row: Row): RsvpRecord {
  return {
    id: asString(row.id),
    eventId: asString(row.event_id),
    attendeeId: asString(row.attendee_id),
    attendeeName: asString(row.attendee_name),
    attendeePubkey: asString(row.attendee_pubkey) as Hex,
    attendeeCkbAddress: asString(row.attendee_ckb_address),
    status: asString(row.status) as RsvpStatus,
    reputationTier: asString(row.reputation_tier) as RsvpRecord['reputationTier'],
    stakeMultiplier: asNumber(row.stake_multiplier),
    requiredStakeShannons: asString(row.required_stake_shannons),
    rsvpSecretHash: asString(row.rsvp_secret_hash ?? '') as Hex,
    holdDeadlineAt: asNullableNumber(row.hold_deadline_at),
    paymentHash: asNullableString(row.payment_hash) as Hex | null,
    paymentPreimage: asNullableString(row.payment_preimage) as Hex | null,
    invoiceAddress: asNullableString(row.invoice_address),
    invoiceStatus: asNullableString(row.invoice_status) as FiberInvoiceStatus | null,
    holdLockedAt: asNullableNumber(row.hold_locked_at),
    checkedInAt: asNullableNumber(row.checked_in_at),
    checkinReceiptSig: asNullableString(row.checkin_receipt_sig) as Hex | null,
    settledAt: asNullableNumber(row.settled_at),
    payoutReceivedShannons: asString(row.payout_received_shannons),
    payoutPaymentHash: asNullableString(row.payout_payment_hash) as Hex | null,
    waitlistPosition: asNullableNumber(row.waitlist_position),
    reputationApplied: Boolean(asNumber(row.reputation_applied ?? 0)),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

function mapPayout(row: Row): PayoutRecord {
  return {
    id: asString(row.id),
    eventId: asString(row.event_id),
    recipientId: asString(row.recipient_id),
    recipientName: asString(row.recipient_name),
    recipientPubkey: asString(row.recipient_pubkey) as Hex,
    reason: asString(row.reason) as PayoutRecord['reason'],
    amountShannons: asString(row.amount_shannons),
    paymentHash: asNullableString(row.payment_hash) as Hex | null,
    status: asString(row.status) as PayoutRecord['status'],
    feeShannons: asString(row.fee_shannons),
    latencyMs: asNullableNumber(row.latency_ms),
    error: asNullableString(row.error),
    createdAt: asNumber(row.created_at),
  };
}

function mapReputation(row: Row): ReputationRecord {
  return {
    attendeePubkey: asString(row.attendee_pubkey) as Hex,
    attendeeId: asString(row.attendee_id),
    attendeeName: asString(row.attendee_name),
    attendedCount: asNumber(row.attended_count),
    noShowCount: asNumber(row.no_show_count),
    earlyCancelCount: asNumber(row.early_cancel_count),
    totalEarnedShannons: asString(row.total_earned_shannons),
    totalForfeitedShannons: asString(row.total_forfeited_shannons),
    reliabilityScore: asNumber(row.reliability_score),
    tier: asString(row.tier) as ReputationRecord['tier'],
    stakeMultiplier: asNumber(row.stake_multiplier),
    ckbReputationTxHash: asNullableString(row.ckb_reputation_tx_hash) as Hex | null,
    updatedAt: asNumber(row.updated_at),
  };
}

function mapTelemetry(row: Row): TelemetryEvent {
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(asString(row.data));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }
  return {
    ...(row.seq !== undefined ? { seq: asNumber(row.seq) } : {}),
    id: asString(row.id),
    timestamp: asNumber(row.timestamp),
    eventId: asNullableString(row.event_id),
    kind: asString(row.kind) as TelemetryEvent['kind'],
    summary: asString(row.summary),
    data,
  };
}

const RSVP_COLUMN_MAP: Record<string, string> = {
  attendeeId: 'attendee_id',
  attendeeName: 'attendee_name',
  attendeePubkey: 'attendee_pubkey',
  attendeeCkbAddress: 'attendee_ckb_address',
  status: 'status',
  reputationTier: 'reputation_tier',
  stakeMultiplier: 'stake_multiplier',
  requiredStakeShannons: 'required_stake_shannons',
  rsvpSecretHash: 'rsvp_secret_hash',
  holdDeadlineAt: 'hold_deadline_at',
  paymentHash: 'payment_hash',
  paymentPreimage: 'payment_preimage',
  invoiceAddress: 'invoice_address',
  invoiceStatus: 'invoice_status',
  holdLockedAt: 'hold_locked_at',
  checkedInAt: 'checked_in_at',
  checkinReceiptSig: 'checkin_receipt_sig',
  settledAt: 'settled_at',
  payoutReceivedShannons: 'payout_received_shannons',
  payoutPaymentHash: 'payout_payment_hash',
  waitlistPosition: 'waitlist_position',
  reputationApplied: 'reputation_applied',
  updatedAt: 'updated_at',
};

export class TurnupDatabase {
  private readonly db: DatabaseSync;
  private txDepth = 0;
  private closed = false;

  constructor(filePath = ':memory:') {
    if (filePath !== ':memory:' && !filePath.startsWith('file:')) {
      mkdirSync(dirname(resolve(filePath)), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(TABLES);
    this.migrate();
    this.db.exec(INDEXES);
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    if (!cols.some((c) => asString(c.name) === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  }

  private migrate(): void {
    // Reputation table changed primary key from attendee_id to attendee_pubkey.
    const repSqlRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='reputation'")
      .get() as Row | undefined;
    const repSql = asString(repSqlRow?.sql ?? '');
    if (repSql && !/attendee_pubkey\s+TEXT\s+PRIMARY\s+KEY/i.test(repSql)) {
      this.db.exec(`
        ALTER TABLE reputation RENAME TO reputation_legacy;
        CREATE TABLE reputation (
          attendee_pubkey TEXT PRIMARY KEY,
          attendee_id TEXT NOT NULL,
          attendee_name TEXT NOT NULL,
          attended_count INTEGER NOT NULL DEFAULT 0,
          no_show_count INTEGER NOT NULL DEFAULT 0,
          early_cancel_count INTEGER NOT NULL DEFAULT 0,
          total_earned_shannons TEXT NOT NULL DEFAULT '0',
          total_forfeited_shannons TEXT NOT NULL DEFAULT '0',
          reliability_score INTEGER NOT NULL DEFAULT 100,
          tier TEXT NOT NULL DEFAULT 'standard',
          stake_multiplier INTEGER NOT NULL DEFAULT 1,
          ckb_reputation_tx_hash TEXT,
          updated_at INTEGER NOT NULL
        );
        INSERT OR REPLACE INTO reputation (
          attendee_pubkey, attendee_id, attendee_name, attended_count,
          no_show_count, early_cancel_count, total_earned_shannons,
          total_forfeited_shannons, reliability_score, tier, stake_multiplier,
          ckb_reputation_tx_hash, updated_at
        )
        SELECT lower(attendee_pubkey), attendee_id, attendee_name, attended_count,
          no_show_count, early_cancel_count, total_earned_shannons,
          total_forfeited_shannons, reliability_score, tier, stake_multiplier,
          ckb_reputation_tx_hash, updated_at
        FROM reputation_legacy ORDER BY updated_at ASC;
        DROP TABLE reputation_legacy;
      `);
    }
    this.ensureColumn('events', 'sponsor_funded_shannons', "sponsor_funded_shannons TEXT NOT NULL DEFAULT '0'");
    this.ensureColumn('events', 'sponsor_invoice_address', 'sponsor_invoice_address TEXT');
    this.ensureColumn('events', 'sponsor_payment_hash', 'sponsor_payment_hash TEXT');
    this.ensureColumn('events', 'settlement_phase', "settlement_phase TEXT NOT NULL DEFAULT 'idle'");
    this.ensureColumn('events', 'anchor_status', "anchor_status TEXT NOT NULL DEFAULT 'anchored'");
    this.ensureColumn('events', 'host_token_hash', "host_token_hash TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('events', 'kiosk_token_hash', "kiosk_token_hash TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('rsvps', 'rsvp_secret_hash', "rsvp_secret_hash TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('rsvps', 'hold_deadline_at', 'hold_deadline_at INTEGER');
    this.ensureColumn('rsvps', 'reputation_applied', 'reputation_applied INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('reputation', 'identity_token_hash', 'identity_token_hash TEXT');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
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

  // -------------------------------------------------------------------------
  // Runtime state (simulated Fiber / offline CKB snapshots across restarts)
  // -------------------------------------------------------------------------

  getRuntimeState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM runtime_state WHERE key = ?').get(key) as Row | undefined;
    return row ? asString(row.value) : null;
  }

  setRuntimeState(key: string, value: string, updatedAt = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO runtime_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, updatedAt);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  saveEvent(event: TurnupEvent): void {
    this.db
      .prepare(
        `INSERT INTO events (
          id, slug, title, description, venue, host_id, host_name, host_pubkey,
          capacity, stake_shannons, sponsor_pool_shannons, sponsor_funded_shannons,
          sponsor_invoice_address, sponsor_payment_hash, split_mode, status,
          settlement_phase, anchor_status, starts_at, checkin_cutoff_at,
          early_cancel_deadline_at, qr_secret, host_token_hash, kiosk_token_hash,
          created_at, settled_at, ckb_create_tx_hash, ckb_settle_tx_hash,
          attendance_merkle_root, total_forfeited_shannons,
          total_distributed_shannons, protocol_fee_shannons
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          slug = excluded.slug,
          title = excluded.title,
          description = excluded.description,
          venue = excluded.venue,
          host_id = excluded.host_id,
          host_name = excluded.host_name,
          host_pubkey = excluded.host_pubkey,
          capacity = excluded.capacity,
          stake_shannons = excluded.stake_shannons,
          sponsor_pool_shannons = excluded.sponsor_pool_shannons,
          sponsor_funded_shannons = excluded.sponsor_funded_shannons,
          sponsor_invoice_address = excluded.sponsor_invoice_address,
          sponsor_payment_hash = excluded.sponsor_payment_hash,
          split_mode = excluded.split_mode,
          status = excluded.status,
          settlement_phase = excluded.settlement_phase,
          anchor_status = excluded.anchor_status,
          starts_at = excluded.starts_at,
          checkin_cutoff_at = excluded.checkin_cutoff_at,
          early_cancel_deadline_at = excluded.early_cancel_deadline_at,
          qr_secret = excluded.qr_secret,
          host_token_hash = excluded.host_token_hash,
          kiosk_token_hash = excluded.kiosk_token_hash,
          created_at = excluded.created_at,
          settled_at = excluded.settled_at,
          ckb_create_tx_hash = excluded.ckb_create_tx_hash,
          ckb_settle_tx_hash = excluded.ckb_settle_tx_hash,
          attendance_merkle_root = excluded.attendance_merkle_root,
          total_forfeited_shannons = excluded.total_forfeited_shannons,
          total_distributed_shannons = excluded.total_distributed_shannons,
          protocol_fee_shannons = excluded.protocol_fee_shannons`,
      )
      .run(
        event.id,
        event.slug,
        event.title,
        event.description,
        event.venue,
        event.hostId,
        event.hostName,
        event.hostPubkey,
        event.capacity,
        event.stakeShannons,
        event.sponsorPoolShannons,
        event.sponsorFundedShannons,
        event.sponsorInvoiceAddress,
        event.sponsorPaymentHash,
        event.splitMode,
        event.status,
        event.settlementPhase,
        event.anchorStatus,
        event.startsAt,
        event.checkinCutoffAt,
        event.earlyCancelDeadlineAt,
        event.qrSecret,
        event.hostTokenHash,
        event.kioskTokenHash,
        event.createdAt,
        event.settledAt,
        event.ckbCreateTxHash,
        event.ckbSettleTxHash,
        event.attendanceMerkleRoot,
        event.totalForfeitedShannons,
        event.totalDistributedShannons,
        event.protocolFeeShannons,
      );
  }

  getEvent(id: string): TurnupEvent | null {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Row | undefined;
    return row ? mapEvent(row) : null;
  }

  getEventBySlug(slug: string): TurnupEvent | null {
    const row = this.db.prepare('SELECT * FROM events WHERE slug = ?').get(slug) as Row | undefined;
    return row ? mapEvent(row) : null;
  }

  listEvents(): TurnupEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM events ORDER BY created_at DESC, rowid DESC')
      .all() as Row[];
    return rows.map(mapEvent);
  }

  // -------------------------------------------------------------------------
  // RSVPs
  // -------------------------------------------------------------------------

  saveRsvp(rsvp: RsvpRecord): void {
    this.db
      .prepare(
        `INSERT INTO rsvps (
          id, event_id, attendee_id, attendee_name, attendee_pubkey,
          attendee_ckb_address, status, reputation_tier, stake_multiplier,
          required_stake_shannons, rsvp_secret_hash, hold_deadline_at,
          payment_hash, payment_preimage, invoice_address, invoice_status,
          hold_locked_at, checked_in_at, checkin_receipt_sig, settled_at,
          payout_received_shannons, payout_payment_hash, waitlist_position,
          reputation_applied, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          event_id = excluded.event_id,
          attendee_id = excluded.attendee_id,
          attendee_name = excluded.attendee_name,
          attendee_pubkey = excluded.attendee_pubkey,
          attendee_ckb_address = excluded.attendee_ckb_address,
          status = excluded.status,
          reputation_tier = excluded.reputation_tier,
          stake_multiplier = excluded.stake_multiplier,
          required_stake_shannons = excluded.required_stake_shannons,
          rsvp_secret_hash = excluded.rsvp_secret_hash,
          hold_deadline_at = excluded.hold_deadline_at,
          payment_hash = excluded.payment_hash,
          payment_preimage = excluded.payment_preimage,
          invoice_address = excluded.invoice_address,
          invoice_status = excluded.invoice_status,
          hold_locked_at = excluded.hold_locked_at,
          checked_in_at = excluded.checked_in_at,
          checkin_receipt_sig = excluded.checkin_receipt_sig,
          settled_at = excluded.settled_at,
          payout_received_shannons = excluded.payout_received_shannons,
          payout_payment_hash = excluded.payout_payment_hash,
          waitlist_position = excluded.waitlist_position,
          reputation_applied = excluded.reputation_applied,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        rsvp.id,
        rsvp.eventId,
        rsvp.attendeeId,
        rsvp.attendeeName,
        rsvp.attendeePubkey,
        rsvp.attendeeCkbAddress,
        rsvp.status,
        rsvp.reputationTier,
        rsvp.stakeMultiplier,
        rsvp.requiredStakeShannons,
        rsvp.rsvpSecretHash,
        rsvp.holdDeadlineAt,
        rsvp.paymentHash,
        rsvp.paymentPreimage,
        rsvp.invoiceAddress,
        rsvp.invoiceStatus,
        rsvp.holdLockedAt,
        rsvp.checkedInAt,
        rsvp.checkinReceiptSig,
        rsvp.settledAt,
        rsvp.payoutReceivedShannons,
        rsvp.payoutPaymentHash,
        rsvp.waitlistPosition,
        rsvp.reputationApplied ? 1 : 0,
        rsvp.createdAt,
        rsvp.updatedAt,
      );
  }

  deleteRsvp(id: string): void {
    this.db.prepare('DELETE FROM rsvps WHERE id = ?').run(id);
  }

  getRsvp(id: string): RsvpRecord | null {
    const row = this.db.prepare('SELECT * FROM rsvps WHERE id = ?').get(id) as Row | undefined;
    return row ? mapRsvp(row) : null;
  }

  listRsvpsByEvent(eventId: string): RsvpRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM rsvps WHERE event_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(eventId) as Row[];
    return rows.map(mapRsvp);
  }

  listRsvpsByAttendee(attendeeId: string): RsvpRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM rsvps WHERE attendee_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(attendeeId) as Row[];
    return rows.map(mapRsvp);
  }

  /** Conditional state transition: only updates if the row is still in expectedStatus. */
  updateRsvpStatusIf(
    id: string,
    expectedStatus: RsvpStatus,
    patch: Partial<Omit<RsvpRecord, 'id' | 'eventId' | 'createdAt'>>,
  ): boolean {
    return this.transaction(() => {
      const current = this.getRsvp(id);
      if (!current || current.status !== expectedStatus) return false;
      const merged: RsvpRecord = {
        ...current,
        ...patch,
        updatedAt: patch.updatedAt ?? current.updatedAt,
      };
      const entries = Object.entries(patch);
      const sets: string[] = [];
      const values: Array<string | number | null> = [];
      for (const [key] of entries) {
        const column = RSVP_COLUMN_MAP[key];
        if (!column) continue;
        const value = merged[key as keyof RsvpRecord];
        sets.push(`${column} = ?`);
        if (typeof value === 'boolean') values.push(value ? 1 : 0);
        else if (value === undefined) values.push(null);
        else values.push(value as string | number | null);
      }
      if (!sets.some((s) => s.startsWith('updated_at ='))) {
        sets.push('updated_at = ?');
        values.push(merged.updatedAt);
      }
      if (sets.length === 0) return true;
      const result = this.db
        .prepare(`UPDATE rsvps SET ${sets.join(', ')} WHERE id = ? AND status = ?`)
        .run(...values, id, expectedStatus);
      return Number(result.changes) === 1;
    });
  }

  // -------------------------------------------------------------------------
  // Payouts
  // -------------------------------------------------------------------------

  savePayout(payout: PayoutRecord): void {
    this.db
      .prepare(
        `INSERT INTO payouts (
          id, event_id, recipient_id, recipient_name, recipient_pubkey, reason,
          amount_shannons, payment_hash, status, fee_shannons, latency_ms,
          error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          event_id = excluded.event_id,
          recipient_id = excluded.recipient_id,
          recipient_name = excluded.recipient_name,
          recipient_pubkey = excluded.recipient_pubkey,
          reason = excluded.reason,
          amount_shannons = excluded.amount_shannons,
          payment_hash = excluded.payment_hash,
          status = excluded.status,
          fee_shannons = excluded.fee_shannons,
          latency_ms = excluded.latency_ms,
          error = excluded.error,
          created_at = excluded.created_at`,
      )
      .run(
        payout.id,
        payout.eventId,
        payout.recipientId,
        payout.recipientName,
        payout.recipientPubkey,
        payout.reason,
        payout.amountShannons,
        payout.paymentHash,
        payout.status,
        payout.feeShannons,
        payout.latencyMs,
        payout.error,
        payout.createdAt,
      );
  }

  getPayout(id: string): PayoutRecord | null {
    const row = this.db.prepare('SELECT * FROM payouts WHERE id = ?').get(id) as Row | undefined;
    return row ? mapPayout(row) : null;
  }

  listPayoutsByEvent(eventId: string): PayoutRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM payouts WHERE event_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(eventId) as Row[];
    return rows.map(mapPayout);
  }

  // -------------------------------------------------------------------------
  // Reputation (canonical key = normalized attendee pubkey)
  // -------------------------------------------------------------------------

  saveReputation(record: ReputationRecord): void {
    this.db
      .prepare(
        `INSERT INTO reputation (
          attendee_pubkey, attendee_id, attendee_name, attended_count,
          no_show_count, early_cancel_count, total_earned_shannons,
          total_forfeited_shannons, reliability_score, tier, stake_multiplier,
          ckb_reputation_tx_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(attendee_pubkey) DO UPDATE SET
          attendee_id = excluded.attendee_id,
          attendee_name = excluded.attendee_name,
          attended_count = excluded.attended_count,
          no_show_count = excluded.no_show_count,
          early_cancel_count = excluded.early_cancel_count,
          total_earned_shannons = excluded.total_earned_shannons,
          total_forfeited_shannons = excluded.total_forfeited_shannons,
          reliability_score = excluded.reliability_score,
          tier = excluded.tier,
          stake_multiplier = excluded.stake_multiplier,
          ckb_reputation_tx_hash = excluded.ckb_reputation_tx_hash,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.attendeePubkey.toLowerCase(),
        record.attendeeId,
        record.attendeeName,
        record.attendedCount,
        record.noShowCount,
        record.earlyCancelCount,
        record.totalEarnedShannons,
        record.totalForfeitedShannons,
        record.reliabilityScore,
        record.tier,
        record.stakeMultiplier,
        record.ckbReputationTxHash,
        record.updatedAt,
      );
  }

  getReputation(attendeePubkey: string): ReputationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM reputation WHERE attendee_pubkey = ?')
      .get(attendeePubkey.toLowerCase()) as Row | undefined;
    return row ? mapReputation(row) : null;
  }

  getReputationByAttendeeId(attendeeId: string): ReputationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM reputation WHERE attendee_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(attendeeId) as Row | undefined;
    return row ? mapReputation(row) : null;
  }

  getIdentityTokenHash(attendeePubkey: string): Hex | null {
    const row = this.db
      .prepare('SELECT identity_token_hash FROM reputation WHERE attendee_pubkey = ?')
      .get(attendeePubkey.toLowerCase()) as Row | undefined;
    return row ? (asNullableString(row.identity_token_hash) as Hex | null) : null;
  }

  setIdentityTokenHash(attendeePubkey: string, tokenHash: Hex): void {
    this.db
      .prepare('UPDATE reputation SET identity_token_hash = ? WHERE attendee_pubkey = ?')
      .run(tokenHash, attendeePubkey.toLowerCase());
  }

  listReputation(): ReputationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM reputation ORDER BY attended_count DESC, attendee_pubkey ASC')
      .all() as Row[];
    return rows.map(mapReputation);
  }

  // -------------------------------------------------------------------------
  // Telemetry
  // -------------------------------------------------------------------------

  insertTelemetry(event: TelemetryEvent): number {
    const result = this.db
      .prepare(
        `INSERT INTO telemetry (id, timestamp, event_id, kind, summary, data)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.timestamp,
        event.eventId,
        event.kind,
        event.summary,
        JSON.stringify(event.data ?? {}),
      );
    return Number(result.lastInsertRowid);
  }

  listRecentTelemetry(limit = 100, eventId?: string): TelemetryEvent[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = eventId
      ? (this.db
          .prepare('SELECT * FROM telemetry WHERE event_id = ? ORDER BY seq DESC LIMIT ?')
          .all(eventId, safeLimit) as Row[])
      : (this.db.prepare('SELECT * FROM telemetry ORDER BY seq DESC LIMIT ?').all(safeLimit) as Row[]);
    return rows.reverse().map(mapTelemetry);
  }

  listTelemetrySinceSeq(lastSeq: number, eventId?: string, limit = 500): TelemetryEvent[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeSeq = Number.isFinite(lastSeq) ? Math.floor(lastSeq) : 0;
    const rows = eventId
      ? (this.db
          .prepare('SELECT * FROM telemetry WHERE seq > ? AND event_id = ? ORDER BY seq ASC LIMIT ?')
          .all(safeSeq, eventId, safeLimit) as Row[])
      : (this.db
          .prepare('SELECT * FROM telemetry WHERE seq > ? ORDER BY seq ASC LIMIT ?')
          .all(safeSeq, safeLimit) as Row[]);
    return rows.map(mapTelemetry);
  }
}
