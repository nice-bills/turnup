import {
  SHANNONS_PER_CKB,
  generateHoldSecret,
  sha256Hex,
  verifyPreimage,
  type DemoParticipant,
  type FiberCurrency,
  type FiberEngine,
  type FiberInvoiceStatus,
  type FiberPaymentResult,
  type FiberPaymentStatus,
  type Hex,
  type HoldInvoiceResult,
  type NodeBalanceSnapshot,
  type StandardInvoiceResult,
} from '@turnup/shared';
import {
  DEFAULT_FINAL_EXPIRY_DELTA_MS,
  DEFAULT_HOLD_EXPIRY_SECONDS,
  DEFAULT_STANDARD_EXPIRY_SECONDS,
  normalizeHex,
  validateFinalExpiryDeltaMs,
} from './live-engine.js';

interface SimNode {
  id: string;
  name: string;
  role: 'hub' | 'host' | 'attendee';
  pubkey: Hex;
  ckbAddress: string;
}

interface SimChannel {
  /** Non-hub channel counterparty. */
  peerId: string;
  /** Available balances. */
  peerLocal: bigint;
  hubLocal: bigint;
  /** Pending TLC balances on each side. */
  peerOfferedTlc: bigint;
  hubOfferedTlc: bigint;
  peerReceivedTlc: bigint;
  hubReceivedTlc: bigint;
}

interface SimInvoice {
  paymentHash: Hex;
  paymentPreimage: Hex;
  invoiceAddress: string;
  amount: bigint;
  description: string;
  expirySeconds: number;
  finalExpiryDeltaMs: number;
  /** Hold invoices lock a TLC until cancelled/settled; standard invoices auto-settle. */
  isHold: boolean;
  status: FiberInvoiceStatus;
  createdAt: number;
  expiresAt: number;
  payerNodeId: string | null;
}

export interface SimulatedFiberEngineOptions {
  currency?: FiberCurrency;
  /** Available balance on each side of every hub<->peer channel. Default 500 CKB. */
  initialBalanceShannons?: bigint;
  /** When true, cancelling an already-cancelled invoice throws instead of returning idempotently. */
  strictCancel?: boolean;
}

const DEFAULT_CHANNEL_SIDE_SHANNONS = 500n * SHANNONS_PER_CKB;

const SIM_NODE_DEFS: Array<{
  id: string;
  name: string;
  role: 'hub' | 'host' | 'attendee';
}> = [
  { id: 'hub', name: 'Turnup Hub', role: 'hub' },
  { id: 'host', name: 'Host Venue', role: 'host' },
  { id: 'alice', name: 'Alice', role: 'attendee' },
  { id: 'bob', name: 'Bob', role: 'attendee' },
  { id: 'charlie', name: 'Charlie', role: 'attendee' },
];

function deterministicPubkey(id: string): Hex {
  const digest = sha256Hex(`turnup:simulated-pubkey:${id}`);
  return `0x02${digest.slice(2, 66)}` as Hex;
}

function deterministicAddress(id: string): string {
  const digest = sha256Hex(`turnup:simulated-ckb-address:${id}`);
  return `ckt1qyq${digest.slice(2, 42)}`;
}

function invoiceAddressFor(currency: FiberCurrency, paymentHash: Hex): string {
  const hrp = currency === 'Fibb' ? 'fibb' : currency === 'Fibt' ? 'fibt' : 'fibd';
  return `${hrp}1sim${paymentHash.slice(2)}`;
}

export class SimulatedFiberEngine implements FiberEngine {
  readonly mode = 'simulated' as const;
  readonly currency: FiberCurrency;

  private readonly nodes = new Map<string, SimNode>();
  private readonly nodeOrder: string[] = [];
  private readonly channels = new Map<string, SimChannel>();
  private readonly invoices = new Map<string, SimInvoice>();
  private readonly payouts = new Map<string, FiberPaymentResult>();
  private readonly strictCancel: boolean;

  constructor(options: SimulatedFiberEngineOptions = {}) {
    this.currency = options.currency ?? 'Fibd';
    this.strictCancel = options.strictCancel ?? false;
    const sideBalance =
      options.initialBalanceShannons ?? DEFAULT_CHANNEL_SIDE_SHANNONS;
    if (sideBalance <= 0n) {
      throw new RangeError('initialBalanceShannons must be positive');
    }

    for (const def of SIM_NODE_DEFS) {
      const node: SimNode = {
        id: def.id,
        name: def.name,
        role: def.role,
        pubkey: deterministicPubkey(def.id),
        ckbAddress: deterministicAddress(def.id),
      };
      this.nodes.set(node.id, node);
      this.nodeOrder.push(node.id);
      if (node.role !== 'hub') {
        this.channels.set(node.id, {
          peerId: node.id,
          peerLocal: sideBalance,
          hubLocal: sideBalance,
          peerOfferedTlc: 0n,
          hubOfferedTlc: 0n,
          peerReceivedTlc: 0n,
          hubReceivedTlc: 0n,
        });
      }
    }
  }

  private invoiceKey(paymentHash: string): string {
    return normalizeHex(paymentHash);
  }

  private getInvoice(paymentHash: string): SimInvoice {
    const key = this.invoiceKey(paymentHash);
    const invoice = this.invoices.get(key);
    if (!invoice) {
      throw new Error(`Simulated invoice not found: ${paymentHash}`);
    }
    this.refreshExpiry(invoice);
    return invoice;
  }

  private refreshExpiry(invoice: SimInvoice): void {
    if (invoice.status === 'Open' && Date.now() >= invoice.expiresAt) {
      invoice.status = 'Expired';
    }
  }

  private findInvoiceByAddress(invoiceAddress: string): SimInvoice | undefined {
    for (const invoice of this.invoices.values()) {
      if (invoice.invoiceAddress === invoiceAddress) {
        this.refreshExpiry(invoice);
        return invoice;
      }
    }
    return undefined;
  }

  private channelFor(nodeId: string): SimChannel {
    const channel = this.channels.get(nodeId);
    if (!channel) {
      throw new Error(`No simulated Fiber channel for node "${nodeId}"`);
    }
    return channel;
  }

  private toParticipant(node: SimNode): DemoParticipant {
    return {
      id: node.id,
      name: node.name,
      role: node.role,
      pubkey: node.pubkey,
      ckbAddress: node.ckbAddress,
    };
  }

  async createHoldInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
    finalExpiryDeltaMs?: number;
  }): Promise<HoldInvoiceResult> {
    const amount = BigInt(params.amountShannons);
    if (amount <= 0n) {
      throw new RangeError(
        `Hold invoice amount must be positive, got ${params.amountShannons}`,
      );
    }
    const expirySeconds = params.expirySeconds ?? DEFAULT_HOLD_EXPIRY_SECONDS;
    if (!Number.isInteger(expirySeconds) || expirySeconds <= 0) {
      throw new RangeError(
        `expirySeconds must be a positive integer, got ${expirySeconds}`,
      );
    }
    const finalExpiryDeltaMs = validateFinalExpiryDeltaMs(
      params.finalExpiryDeltaMs ?? DEFAULT_FINAL_EXPIRY_DELTA_MS,
    );

    const { paymentPreimage, paymentHash } = generateHoldSecret();
    const createdAt = Date.now();
    const invoice: SimInvoice = {
      paymentHash,
      paymentPreimage,
      invoiceAddress: invoiceAddressFor(this.currency, paymentHash),
      amount,
      description: params.description,
      expirySeconds,
      finalExpiryDeltaMs,
      isHold: true,
      status: 'Open',
      createdAt,
      expiresAt: createdAt + expirySeconds * 1000,
      payerNodeId: null,
    };
    this.invoices.set(this.invoiceKey(paymentHash), invoice);

    return {
      paymentHash,
      paymentPreimage,
      invoiceAddress: invoice.invoiceAddress,
      amountShannons: amount.toString(),
      status: 'Open',
      expiresAt: invoice.expiresAt,
    };
  }

  async createStandardInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
  }): Promise<StandardInvoiceResult> {
    const amount = BigInt(params.amountShannons);
    if (amount <= 0n) {
      throw new RangeError(
        `Standard invoice amount must be positive, got ${params.amountShannons}`,
      );
    }
    const expirySeconds = params.expirySeconds ?? DEFAULT_STANDARD_EXPIRY_SECONDS;
    if (!Number.isInteger(expirySeconds) || expirySeconds <= 0) {
      throw new RangeError(
        `expirySeconds must be a positive integer, got ${expirySeconds}`,
      );
    }

    const { paymentPreimage, paymentHash } = generateHoldSecret();
    const createdAt = Date.now();
    const invoice: SimInvoice = {
      paymentHash,
      paymentPreimage,
      invoiceAddress: invoiceAddressFor(this.currency, paymentHash),
      amount,
      description: params.description,
      expirySeconds,
      finalExpiryDeltaMs: DEFAULT_FINAL_EXPIRY_DELTA_MS,
      isHold: false,
      status: 'Open',
      createdAt,
      expiresAt: createdAt + expirySeconds * 1000,
      payerNodeId: null,
    };
    this.invoices.set(this.invoiceKey(paymentHash), invoice);

    return {
      paymentHash,
      invoiceAddress: invoice.invoiceAddress,
      amountShannons: amount.toString(),
      status: 'Open',
      expiresAt: invoice.expiresAt,
    };
  }

  async payHoldInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    let invoice = this.findInvoiceByAddress(params.invoiceAddress);
    if (!invoice) {
      invoice = this.getInvoice(params.paymentHash);
    }

    if (invoice.paymentHash.toLowerCase() !== normalizeHex(params.paymentHash)) {
      throw new Error('Invoice address does not match payment hash');
    }

    const payer = this.nodes.get(params.payerNodeId);
    if (!payer) {
      throw new Error(`Unknown simulated payer node: ${params.payerNodeId}`);
    }
    if (payer.role === 'hub') {
      throw new Error('Hub cannot pay its own Hold Invoice');
    }

    this.refreshExpiry(invoice);
    if (invoice.status === 'Received') {
      return { status: 'Received', paymentStatus: 'Inflight' };
    }
    if (invoice.status === 'Paid') {
      return { status: 'Paid', paymentStatus: 'Success' };
    }
    if (invoice.status === 'Cancelled' || invoice.status === 'Expired') {
      return { status: invoice.status, paymentStatus: 'Failed' };
    }

    const channel = this.channelFor(payer.id);
    if (channel.peerLocal < invoice.amount) {
      return { status: 'Open', paymentStatus: 'Failed' };
    }

    // Lock the TLC: payer's available balance moves into offered TLC,
    // hub holds it as received TLC (not spendable until settled).
    channel.peerLocal -= invoice.amount;
    channel.peerOfferedTlc += invoice.amount;
    channel.hubReceivedTlc += invoice.amount;
    invoice.status = 'Received';
    invoice.payerNodeId = payer.id;

    return { status: 'Received', paymentStatus: 'Inflight' };
  }

  async payStandardInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    let invoice = this.findInvoiceByAddress(params.invoiceAddress);
    if (!invoice) {
      invoice = this.getInvoice(params.paymentHash);
    }

    if (invoice.paymentHash.toLowerCase() !== normalizeHex(params.paymentHash)) {
      throw new Error('Invoice address does not match payment hash');
    }

    const payer = this.nodes.get(params.payerNodeId);
    if (!payer) {
      throw new Error(`Unknown simulated payer node: ${params.payerNodeId}`);
    }
    if (payer.role === 'hub') {
      throw new Error('Hub cannot pay its own Invoice');
    }

    this.refreshExpiry(invoice);
    if (invoice.status === 'Paid') {
      return { status: 'Paid', paymentStatus: 'Success' };
    }
    if (invoice.status === 'Cancelled' || invoice.status === 'Expired') {
      return { status: invoice.status, paymentStatus: 'Failed' };
    }

    const channel = this.channelFor(payer.id);
    if (channel.peerLocal < invoice.amount) {
      return { status: 'Open', paymentStatus: 'Failed' };
    }

    // Standard invoice auto-settles immediately: payer -> hub, no TLC hold.
    channel.peerLocal -= invoice.amount;
    channel.hubLocal += invoice.amount;
    invoice.status = 'Paid';
    invoice.payerNodeId = payer.id;

    return { status: 'Paid', paymentStatus: 'Success' };
  }

  async getInvoiceStatus(paymentHash: Hex): Promise<FiberInvoiceStatus> {
    return this.getInvoice(paymentHash).status;
  }

  async getPaymentStatus(paymentHash: Hex): Promise<FiberPaymentResult | null> {
    const stored = this.payouts.get(this.invoiceKey(paymentHash));
    return stored ?? null;
  }

  async cancelHoldInvoice(
    paymentHash: Hex,
  ): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const startedAt = Date.now();
    const invoice = this.getInvoice(paymentHash);

    if (invoice.status === 'Open') {
      invoice.status = 'Cancelled';
      return { status: 'Cancelled', latencyMs: Math.max(0, Date.now() - startedAt) };
    }

    if (invoice.status === 'Received') {
      if (!invoice.payerNodeId) {
        throw new Error('Held invoice has no payer recorded');
      }
      const channel = this.channelFor(invoice.payerNodeId);
      channel.peerOfferedTlc -= invoice.amount;
      channel.hubReceivedTlc -= invoice.amount;
      // Roll back the held TLC to the payer in full — zero fee.
      channel.peerLocal += invoice.amount;
      invoice.status = 'Cancelled';
      return { status: 'Cancelled', latencyMs: Math.max(0, Date.now() - startedAt) };
    }

    if (invoice.status === 'Cancelled') {
      if (this.strictCancel) {
        throw new Error('Invoice already cancelled');
      }
      return { status: 'Cancelled', latencyMs: Math.max(0, Date.now() - startedAt) };
    }

    throw new Error(`Cannot cancel invoice in status ${invoice.status}`);
  }

  async settleHoldInvoice(params: {
    paymentHash: Hex;
    paymentPreimage: Hex;
  }): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const startedAt = Date.now();
    const invoice = this.getInvoice(params.paymentHash);

    if (!verifyPreimage(params.paymentPreimage, invoice.paymentHash)) {
      throw new Error(
        `Invalid payment preimage for ${invoice.paymentHash}: sha256(preimage) mismatch`,
      );
    }
    if (invoice.status !== 'Received') {
      throw new Error(`Cannot settle invoice in status ${invoice.status}`);
    }
    if (!invoice.payerNodeId) {
      throw new Error('Held invoice has no payer recorded');
    }

    const channel = this.channelFor(invoice.payerNodeId);
    channel.peerOfferedTlc -= invoice.amount;
    channel.hubReceivedTlc -= invoice.amount;
    // Settle locked TLC to Hub.
    channel.hubLocal += invoice.amount;
    invoice.status = 'Paid';

    return { status: 'Paid', latencyMs: Math.max(0, Date.now() - startedAt) };
  }

  async sendPayout(params: {
    targetPubkey: Hex;
    amountShannons: string;
    customRecords?: Record<string, string>;
    onDispatched?: (paymentHash: Hex) => void;
  }): Promise<FiberPaymentResult> {
    const startedAt = Date.now();
    const amount = BigInt(params.amountShannons);
    if (amount <= 0n) {
      throw new RangeError(
        `Payout amount must be positive, got ${params.amountShannons}`,
      );
    }
    const { paymentHash, paymentPreimage } = generateHoldSecret();
    params.onDispatched?.(paymentHash);
    const targetKey = normalizeHex(params.targetPubkey).toLowerCase();
    let target: SimNode | undefined;
    for (const node of this.nodes.values()) {
      if (node.pubkey.toLowerCase() === targetKey) {
        target = node;
        break;
      }
    }

    if (!target || target.role === 'hub') {
      const failed: FiberPaymentResult = {
        paymentHash,
        paymentPreimage: null,
        status: 'Failed',
        feeShannons: '0',
        latencyMs: Math.max(0, Date.now() - startedAt),
        failedError: `No simulated Fiber route to pubkey ${params.targetPubkey}`,
      };
      this.payouts.set(this.invoiceKey(paymentHash), failed);
      return failed;
    }

    const channel = this.channelFor(target.id);
    if (channel.hubLocal < amount) {
      const failed: FiberPaymentResult = {
        paymentHash,
        paymentPreimage: null,
        status: 'Failed',
        feeShannons: '0',
        latencyMs: Math.max(0, Date.now() - startedAt),
        failedError: 'Insufficient Hub outbound channel liquidity',
      };
      this.payouts.set(this.invoiceKey(paymentHash), failed);
      return failed;
    }

    // Direct hub -> target channel keysend: no intermediate hop, zero fee.
    channel.hubLocal -= amount;
    channel.peerLocal += amount;

    const success: FiberPaymentResult = {
      paymentHash,
      paymentPreimage,
      status: 'Success',
      feeShannons: '0',
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
    this.payouts.set(this.invoiceKey(paymentHash), success);
    return success;
  }

  async getClusterSnapshot(): Promise<NodeBalanceSnapshot[]> {
    const snapshots: NodeBalanceSnapshot[] = [];

    for (const id of this.nodeOrder) {
      const node = this.nodes.get(id);
      if (!node) continue;
      if (node.role === 'hub') {
        let hubLocal = 0n;
        let hubRemote = 0n;
        let hubPending = 0n;
        for (const channel of this.channels.values()) {
          hubLocal += channel.hubLocal;
          hubRemote += channel.peerLocal;
          hubPending += channel.hubOfferedTlc + channel.hubReceivedTlc;
        }
        snapshots.push({
          nodeId: node.id,
          name: node.name,
          role: node.role,
          pubkey: node.pubkey,
          localBalanceShannons: hubLocal.toString(),
          remoteBalanceShannons: hubRemote.toString(),
          pendingHoldShannons: hubPending.toString(),
          channelCount: this.channels.size,
          connected: true,
        });
      } else {
        const channel = this.channels.get(node.id);
        if (!channel) continue;
        snapshots.push({
          nodeId: node.id,
          name: node.name,
          role: node.role,
          pubkey: node.pubkey,
          localBalanceShannons: channel.peerLocal.toString(),
          remoteBalanceShannons: channel.hubLocal.toString(),
          pendingHoldShannons: (
            channel.peerOfferedTlc + channel.peerReceivedTlc
          ).toString(),
          channelCount: 1,
          connected: true,
        });
      }
    }

    return snapshots;
  }

  getParticipants(): DemoParticipant[] {
    const participants: DemoParticipant[] = [];
    for (const id of this.nodeOrder) {
      const node = this.nodes.get(id);
      if (node) participants.push(this.toParticipant(node));
    }
    return participants;
  }

  exportState(): string {
    return JSON.stringify({
      version: 1,
      currency: this.currency,
      channels: [...this.channels.values()].map((channel) => ({
        peerId: channel.peerId,
        peerLocal: channel.peerLocal.toString(),
        hubLocal: channel.hubLocal.toString(),
        peerOfferedTlc: channel.peerOfferedTlc.toString(),
        hubOfferedTlc: channel.hubOfferedTlc.toString(),
        peerReceivedTlc: channel.peerReceivedTlc.toString(),
        hubReceivedTlc: channel.hubReceivedTlc.toString(),
      })),
      invoices: [...this.invoices.values()].map((invoice) => ({
        paymentHash: invoice.paymentHash,
        paymentPreimage: invoice.paymentPreimage,
        invoiceAddress: invoice.invoiceAddress,
        amount: invoice.amount.toString(),
        description: invoice.description,
        expirySeconds: invoice.expirySeconds,
        finalExpiryDeltaMs: invoice.finalExpiryDeltaMs,
        isHold: invoice.isHold,
        status: invoice.status,
        createdAt: invoice.createdAt,
        expiresAt: invoice.expiresAt,
        payerNodeId: invoice.payerNodeId,
      })),
      payouts: [...this.payouts.entries()].map(([key, payment]) => ({
        key,
        payment,
      })),
    });
  }

  importState(serialized: string): void {
    const parsed = JSON.parse(serialized) as {
      version?: number;
      channels?: Array<Record<string, unknown>>;
      invoices?: Array<Record<string, unknown>>;
      payouts?: Array<{ key?: string; payment?: FiberPaymentResult }>;
    };
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Invalid SimulatedFiberEngine state');
    }

    this.channels.clear();
    for (const raw of parsed.channels ?? []) {
      if (!raw || typeof raw.peerId !== 'string') continue;
      const channel: SimChannel = {
        peerId: raw.peerId,
        peerLocal: BigInt(String(raw.peerLocal ?? '0')),
        hubLocal: BigInt(String(raw.hubLocal ?? '0')),
        peerOfferedTlc: BigInt(String(raw.peerOfferedTlc ?? '0')),
        hubOfferedTlc: BigInt(String(raw.hubOfferedTlc ?? '0')),
        peerReceivedTlc: BigInt(String(raw.peerReceivedTlc ?? '0')),
        hubReceivedTlc: BigInt(String(raw.hubReceivedTlc ?? '0')),
      };
      this.channels.set(channel.peerId, channel);
    }

    this.invoices.clear();
    for (const raw of parsed.invoices ?? []) {
      if (!raw || typeof raw.paymentHash !== 'string') continue;
      const invoice: SimInvoice = {
        paymentHash: normalizeHex(raw.paymentHash),
        paymentPreimage: normalizeHex(String(raw.paymentPreimage ?? '')),
        invoiceAddress: String(raw.invoiceAddress ?? ''),
        amount: BigInt(String(raw.amount ?? '0')),
        description: String(raw.description ?? ''),
        expirySeconds: Number(raw.expirySeconds ?? 0),
        finalExpiryDeltaMs: Number(raw.finalExpiryDeltaMs ?? 0),
        isHold: Boolean(raw.isHold),
        status: String(raw.status ?? 'Open') as FiberInvoiceStatus,
        createdAt: Number(raw.createdAt ?? 0),
        expiresAt: Number(raw.expiresAt ?? 0),
        payerNodeId:
          typeof raw.payerNodeId === 'string' ? raw.payerNodeId : null,
      };
      this.invoices.set(this.invoiceKey(invoice.paymentHash), invoice);
    }

    this.payouts.clear();
    for (const raw of parsed.payouts ?? []) {
      if (!raw || !raw.payment || typeof raw.payment.paymentHash !== 'string') {
        continue;
      }
      const payment: FiberPaymentResult = {
        paymentHash: normalizeHex(raw.payment.paymentHash),
        paymentPreimage: raw.payment.paymentPreimage
          ? normalizeHex(raw.payment.paymentPreimage)
          : null,
        status: raw.payment.status,
        feeShannons: String(raw.payment.feeShannons ?? '0'),
        latencyMs: Number(raw.payment.latencyMs ?? 0),
      };
      if (raw.payment.failedError !== undefined) {
        payment.failedError = raw.payment.failedError;
      }
      const key =
        typeof raw.key === 'string'
          ? this.invoiceKey(raw.key)
          : this.invoiceKey(payment.paymentHash);
      this.payouts.set(key, payment);
    }
  }
}
