// ============================================================================
// Turnup Shared Domain Types & Interfaces
// ============================================================================

export type Hex = `0x${string}`;

export type SplitMode = 'attendee_pool' | 'venue_recovery' | 'sponsor_boosted';

export type EventStatus = 'open' | 'checkin_open' | 'settling' | 'settled' | 'cancelled';

export type RsvpStatus =
  | 'waitlisted'
  | 'pending_hold'
  | 'held'
  | 'vip_confirmed'
  | 'checked_in'
  | 'cancelled_early'
  | 'no_show_settled'
  | 'expired';

export type ReputationTier = 'vip' | 'standard' | 'flaker';

export type FiberInvoiceStatus = 'Open' | 'Received' | 'Paid' | 'Cancelled' | 'Expired';

export type FiberPaymentStatus = 'Created' | 'Inflight' | 'Success' | 'Failed';

export type FiberCurrency = 'Fibb' | 'Fibt' | 'Fibd';

export interface DemoParticipant {
  id: string;
  name: string;
  role: 'hub' | 'host' | 'attendee';
  pubkey: Hex;
  ckbAddress: string;
  rpcUrl?: string;
}

export interface TurnupEvent {
  id: string;
  slug: string;
  title: string;
  description: string;
  venue: string;
  hostId: string;
  hostName: string;
  hostPubkey: Hex;
  capacity: number;
  /** Stake amount in Shannons as decimal string (1 CKB = 100_000_000 Shannons) */
  stakeShannons: string;
  /** Optional sponsor welcome pool in Shannons as decimal string */
  sponsorPoolShannons: string;
  splitMode: SplitMode;
  status: EventStatus;
  startsAt: number; // unix ms
  checkinCutoffAt: number; // unix ms
  earlyCancelDeadlineAt: number; // unix ms
  qrSecret: string;
  createdAt: number;
  settledAt: number | null;
  /** CKB L1 anchoring metadata */
  ckbCreateTxHash: Hex | null;
  ckbSettleTxHash: Hex | null;
  attendanceMerkleRoot: Hex | null;
  /** Settlement summary once settled */
  totalForfeitedShannons: string;
  totalDistributedShannons: string;
  protocolFeeShannons: string;
}

export interface RsvpRecord {
  id: string;
  eventId: string;
  attendeeId: string;
  attendeeName: string;
  attendeePubkey: Hex;
  attendeeCkbAddress: string;
  status: RsvpStatus;
  reputationTier: ReputationTier;
  stakeMultiplier: number; // 0 (VIP), 1 (standard), 2 (flaker)
  requiredStakeShannons: string;
  /** Fiber Hold Invoice fields */
  paymentHash: Hex | null;
  /** Private preimage held by Turnup hub until no-show settlement (never exposed to public API) */
  paymentPreimage: Hex | null;
  invoiceAddress: string | null;
  invoiceStatus: FiberInvoiceStatus | null;
  holdLockedAt: number | null;
  checkedInAt: number | null;
  checkinReceiptSig: Hex | null;
  settledAt: number | null;
  payoutReceivedShannons: string;
  payoutPaymentHash: Hex | null;
  waitlistPosition: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PublicRsvpRecord extends Omit<RsvpRecord, 'paymentPreimage'> {
  /** Only revealed once settled as no-show so anyone can verify sha256(preimage) === paymentHash */
  revealedPreimage: Hex | null;
}

export interface PayoutRecord {
  id: string;
  eventId: string;
  recipientId: string;
  recipientName: string;
  recipientPubkey: Hex;
  reason: 'attendee_reward' | 'venue_recovery' | 'sponsor_bonus' | 'protocol_fee';
  amountShannons: string;
  paymentHash: Hex | null;
  status: 'pending' | 'success' | 'failed';
  feeShannons: string;
  latencyMs: number | null;
  error: string | null;
  createdAt: number;
}

export interface ReputationRecord {
  attendeeId: string;
  attendeeName: string;
  attendeePubkey: Hex;
  attendedCount: number;
  noShowCount: number;
  earlyCancelCount: number;
  totalEarnedShannons: string;
  totalForfeitedShannons: string;
  reliabilityScore: number; // 0..100
  tier: ReputationTier;
  stakeMultiplier: number; // 0 | 1 | 2
  ckbReputationTxHash: Hex | null;
  updatedAt: number;
}

export interface TelemetryEvent {
  id: string;
  timestamp: number;
  eventId: string | null;
  kind:
    | 'event_created'
    | 'ckb_event_anchored'
    | 'rsvp_hold_created'
    | 'rsvp_hold_locked'
    | 'rsvp_vip_confirmed'
    | 'rsvp_waitlisted'
    | 'rsvp_waitlist_promoted'
    | 'rsvp_cancelled_early'
    | 'checkin_verified'
    | 'hold_cancelled_zero_fee'
    | 'noshow_hold_settled'
    | 'payout_sent'
    | 'event_settled'
    | 'ckb_proof_committed'
    | 'ckb_reputation_updated';
  summary: string;
  data: Record<string, unknown>;
}

// ============================================================================
// Fiber Engine Interface (Implemented by @turnup/fiber: Live & Simulated)
// ============================================================================

export interface HoldInvoiceResult {
  paymentHash: Hex;
  paymentPreimage: Hex;
  invoiceAddress: string;
  amountShannons: string;
  status: FiberInvoiceStatus;
  expiresAt: number;
}

export interface FiberPaymentResult {
  paymentHash: Hex;
  paymentPreimage: Hex | null;
  status: FiberPaymentStatus;
  feeShannons: string;
  latencyMs: number;
  failedError?: string;
}

export interface NodeBalanceSnapshot {
  nodeId: string;
  name: string;
  role: 'hub' | 'host' | 'attendee';
  pubkey: Hex;
  localBalanceShannons: string;
  remoteBalanceShannons: string;
  pendingHoldShannons: string;
  channelCount: number;
  connected: boolean;
}

export interface FiberEngine {
  readonly mode: 'live' | 'simulated';
  readonly currency: FiberCurrency;

  /** Create a Hold Invoice on the Hub node (payment_hash only, preimage withheld) */
  createHoldInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
    finalExpiryDeltaMs?: number;
  }): Promise<HoldInvoiceResult>;

  /** Trigger a demo attendee node to pay a Hold Invoice (stays Inflight/Received until cancel or settle) */
  payHoldInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }>;

  /** Check current invoice status on the Hub node (useful for external wallets paying the invoice) */
  getInvoiceStatus(paymentHash: Hex): Promise<FiberInvoiceStatus>;

  /** Cancel a held invoice on check-in or early cancel (releases TLC back to payer at $0 fee) */
  cancelHoldInvoice(paymentHash: Hex): Promise<{ status: FiberInvoiceStatus; latencyMs: number }>;

  /** Settle a held invoice on no-show by revealing payment_preimage to Hub */
  settleHoldInvoice(params: {
    paymentHash: Hex;
    paymentPreimage: Hex;
  }): Promise<{ status: FiberInvoiceStatus; latencyMs: number }>;

  /** Send an instant Fiber payout (keysend) from Hub to a recipient node pubkey */
  sendPayout(params: {
    targetPubkey: Hex;
    amountShannons: string;
    customRecords?: Record<string, string>;
  }): Promise<FiberPaymentResult>;

  /** Snapshot of all managed Fiber nodes & live channel balances for Inspector UI */
  getClusterSnapshot(): Promise<NodeBalanceSnapshot[]>;

  /** List managed demo participants */
  getParticipants(): DemoParticipant[];
}

// ============================================================================
// CKB L1 Client Interface (Implemented by @turnup/ckb: Live Testnet & Offline)
// ============================================================================

export interface CkbAnchorEventParams {
  eventId: string;
  hostPubkey: Hex;
  stakeShannons: string;
  splitMode: SplitMode;
  checkinCutoffAt: number;
  capacity: number;
}

export interface CkbFinalizeEventParams {
  eventId: string;
  previousTxHash: Hex | null;
  attendanceMerkleRoot: Hex;
  checkedInCount: number;
  noShowCount: number;
  totalDistributedShannons: string;
}

export interface CkbUpdateReputationParams {
  attendeePubkey: Hex;
  attendedCount: number;
  noShowCount: number;
  reliabilityScore: number;
  lastEventId: string;
}

export interface CkbTxReceipt {
  txHash: Hex;
  explorerUrl: string;
  mode: 'testnet' | 'devnet' | 'offline';
  cellDataHex: Hex;
  blockNumber?: string;
}

export interface CkbClient {
  readonly mode: 'testnet' | 'devnet' | 'offline';
  readonly contractCodeHash: Hex;

  anchorEvent(params: CkbAnchorEventParams): Promise<CkbTxReceipt>;
  finalizeEventProof(params: CkbFinalizeEventParams): Promise<CkbTxReceipt>;
  updateReputation(params: CkbUpdateReputationParams): Promise<CkbTxReceipt>;
  getExplorerTxUrl(txHash: Hex): string;
  getStatus(): Promise<{
    mode: 'testnet' | 'devnet' | 'offline';
    rpcUrl: string;
    tipBlockNumber: string | null;
    contractDeployed: boolean;
    contractCodeHash: Hex;
    deployerAddress: string | null;
  }>;
}

// ============================================================================
// Constants & Reputation Rules
// ============================================================================

export const SHANNONS_PER_CKB = 100_000_000n;
export const DEFAULT_QR_WINDOW_MS = 10_000;
export const PROTOCOL_FEE_BPS = 500n; // 5.00% on venue_recovery forfeited no-shows only

export function computeReputationTier(attendedCount: number, noShowCount: number): {
  reliabilityScore: number;
  tier: ReputationTier;
  stakeMultiplier: number;
} {
  const total = attendedCount + noShowCount;
  if (total === 0) {
    return { reliabilityScore: 100, tier: 'standard', stakeMultiplier: 1 };
  }
  const reliabilityScore = Math.round((attendedCount / total) * 100);
  if (attendedCount >= 5 && reliabilityScore >= 90) {
    return { reliabilityScore, tier: 'vip', stakeMultiplier: 0 };
  }
  if (total >= 2 && reliabilityScore < 60) {
    return { reliabilityScore, tier: 'flaker', stakeMultiplier: 2 };
  }
  return { reliabilityScore, tier: 'standard', stakeMultiplier: 1 };
}
