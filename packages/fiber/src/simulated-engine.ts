import {
  SHANNONS_PER_CKB,
  generateHoldSecret,
  normalizeHex,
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
  parsePositiveAmount,
  validateExpirySeconds,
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
  peerId: string;
  peerLocal: bigint;
  hubLocal: bigint;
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

const toBigInt = (value: unknown): bigint => BigInt(String(value ?? '0'));

export class SimulatedFiberEngine implements FiberEngine {
  readonly mode = 'simulated' as const;
  readonly currency: FiberCurrency;

  private readonly nodes = new Map<string, SimNode>();
  private readonly channels = new Map<string, SimChannel>();
  private readonly invoices = new Map<string, SimInvoice>();
  private readonly payouts = new Map<string, FiberPaymentResult>();

  constructor(options: SimulatedFiberEngineOptions = {}) {
    this.currency = options.currency ?? 'Fibd';
    const sideBalance =
      options.initialBalanceShannons ?? DEFAULT_CHANNEL_SIDE_SHANNONS;
    if (sideBalance <= 0n) {
      throw new RangeError('initialBalanceShannons must be positive');
    }

    for (const def of SIM_NODE_DEFS) {
      const node: SimNode = {
        ...def,
        pubkey: deterministicPubkey(def.id),
        ckbAddress: deterministicAddress(def.id),
      };
      this.nodes.set(node.id, node);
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

  private getInvoice(paymentHash: string): SimInvoice {
    const invoice = this.invoices.get(normalizeHex(paymentHash));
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

  private createInvoice(
    params: {
      amountShannons: string;
      description: string;
      expirySeconds?: number;
      finalExpiryDeltaMs?: number;
    },
    isHold: boolean,
  ): SimInvoice {
    const amount = parsePositiveAmount(
      params.amountShannons,
      isHold ? 'Hold invoice amount' : 'Standard invoice amount',
    );
    const expirySeconds = validateExpirySeconds(
      params.expirySeconds ??
        (isHold ? DEFAULT_HOLD_EXPIRY_SECONDS : DEFAULT_STANDARD_EXPIRY_SECONDS),
    );
    const finalExpiryDeltaMs = isHold
      ? validateFinalExpiryDeltaMs(
          params.finalExpiryDeltaMs ?? DEFAULT_FINAL_EXPIRY_DELTA_MS,
        )
      : DEFAULT_FINAL_EXPIRY_DELTA_MS;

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
      isHold,
      status: 'Open',
      createdAt,
      expiresAt: createdAt + expirySeconds * 1000,
      payerNodeId: null,
    };
    this.invoices.set(normalizeHex(paymentHash), invoice);
    return invoice;
  }

  async createHoldInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
    finalExpiryDeltaMs?: number;
  }): Promise<HoldInvoiceResult> {
    const invoice = this.createInvoice(params, true);
    return {
      paymentHash: invoice.paymentHash,
      paymentPreimage: invoice.paymentPreimage,
      invoiceAddress: invoice.invoiceAddress,
      amountShannons: invoice.amount.toString(),
      status: 'Open',
      expiresAt: invoice.expiresAt,
    };
  }

  async createStandardInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
  }): Promise<StandardInvoiceResult> {
    const invoice = this.createInvoice(params, false);
    return {
      paymentHash: invoice.paymentHash,
      invoiceAddress: invoice.invoiceAddress,
      amountShannons: invoice.amount.toString(),
      status: 'Open',
      expiresAt: invoice.expiresAt,
    };
  }

  private async payInvoiceFromNode(
    params: {
      payerNodeId: string;
      invoiceAddress: string;
      paymentHash: Hex;
    },
    isHold: boolean,
  ): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    const invoice =
      this.findInvoiceByAddress(params.invoiceAddress) ??
      this.getInvoice(params.paymentHash);

    if (invoice.paymentHash.toLowerCase() !== normalizeHex(params.paymentHash)) {
      throw new Error('Invoice address does not match payment hash');
    }

    const payer = this.nodes.get(params.payerNodeId);
    if (!payer) {
      throw new Error(`Unknown simulated payer node: ${params.payerNodeId}`);
    }
    if (payer.role === 'hub') {
      throw new Error(
        isHold ? 'Hub cannot pay its own Hold Invoice' : 'Hub cannot pay its own Invoice',
      );
    }

    this.refreshExpiry(invoice);
    if (isHold && invoice.status === 'Received') {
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

    channel.peerLocal -= invoice.amount;
    invoice.payerNodeId = payer.id;

    if (isHold) {
      // Lock the TLC: payer balance moves into offered TLC; hub holds it until cancel/settle.
      channel.peerOfferedTlc += invoice.amount;
      channel.hubReceivedTlc += invoice.amount;
      invoice.status = 'Received';
      return { status: 'Received', paymentStatus: 'Inflight' };
    }

    // Standard invoice auto-settles immediately: payer -> hub, no TLC hold.
    channel.hubLocal += invoice.amount;
    invoice.status = 'Paid';
    return { status: 'Paid', paymentStatus: 'Success' };
  }

  payHoldInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    return this.payInvoiceFromNode(params, true);
  }

  payStandardInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    return this.payInvoiceFromNode(params, false);
  }

  async getInvoiceStatus(paymentHash: Hex): Promise<FiberInvoiceStatus> {
    return this.getInvoice(paymentHash).status;
  }

  async getPaymentStatus(paymentHash: Hex): Promise<FiberPaymentResult | null> {
    return this.payouts.get(normalizeHex(paymentHash)) ?? null;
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
      channel.peerLocal += invoice.amount;
      invoice.status = 'Cancelled';
      return { status: 'Cancelled', latencyMs: Math.max(0, Date.now() - startedAt) };
    }

    if (invoice.status === 'Cancelled') {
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
    const amount = parsePositiveAmount(params.amountShannons, 'Payout amount');
    const { paymentHash, paymentPreimage } = generateHoldSecret();
    params.onDispatched?.(paymentHash);

    const targetKey = normalizeHex(params.targetPubkey);
    const target = [...this.nodes.values()].find(
      (node) => node.pubkey.toLowerCase() === targetKey,
    );

    const recordPayout = (result: FiberPaymentResult): FiberPaymentResult => {
      this.payouts.set(normalizeHex(paymentHash), result);
      return result;
    };

    if (!target || target.role === 'hub') {
      return recordPayout({
        paymentHash,
        paymentPreimage: null,
        status: 'Failed',
        feeShannons: '0',
        latencyMs: Math.max(0, Date.now() - startedAt),
        failedError: `No simulated Fiber route to pubkey ${params.targetPubkey}`,
      });
    }

    const channel = this.channelFor(target.id);
    if (channel.hubLocal < amount) {
      return recordPayout({
        paymentHash,
        paymentPreimage: null,
        status: 'Failed',
        feeShannons: '0',
        latencyMs: Math.max(0, Date.now() - startedAt),
        failedError: 'Insufficient Hub outbound channel liquidity',
      });
    }

    channel.hubLocal -= amount;
    channel.peerLocal += amount;

    return recordPayout({
      paymentHash,
      paymentPreimage,
      status: 'Success',
      feeShannons: '0',
      latencyMs: Math.max(0, Date.now() - startedAt),
    });
  }

  async getClusterSnapshot(): Promise<NodeBalanceSnapshot[]> {
    const snapshots: NodeBalanceSnapshot[] = [];

    for (const node of this.nodes.values()) {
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
    return [...this.nodes.values()].map((node) => ({ ...node }));
  }

  exportState(): string {
    return JSON.stringify({
      version: 1,
      currency: this.currency,
      channels: [...this.channels.values()].map((c) => ({
        peerId: c.peerId,
        peerLocal: c.peerLocal.toString(),
        hubLocal: c.hubLocal.toString(),
        peerOfferedTlc: c.peerOfferedTlc.toString(),
        hubOfferedTlc: c.hubOfferedTlc.toString(),
        peerReceivedTlc: c.peerReceivedTlc.toString(),
        hubReceivedTlc: c.hubReceivedTlc.toString(),
      })),
      invoices: [...this.invoices.values()].map((inv) => ({
        ...inv,
        amount: inv.amount.toString(),
      })),
      payouts: [...this.payouts.entries()].map(([key, payment]) => ({
        key,
        payment,
      })),
    });
  }

  importState(serialized: string): void {
    const parsed = JSON.parse(serialized) as {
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
      this.channels.set(raw.peerId, {
        peerId: raw.peerId,
        peerLocal: toBigInt(raw.peerLocal),
        hubLocal: toBigInt(raw.hubLocal),
        peerOfferedTlc: toBigInt(raw.peerOfferedTlc),
        hubOfferedTlc: toBigInt(raw.hubOfferedTlc),
        peerReceivedTlc: toBigInt(raw.peerReceivedTlc),
        hubReceivedTlc: toBigInt(raw.hubReceivedTlc),
      });
    }

    this.invoices.clear();
    for (const raw of parsed.invoices ?? []) {
      if (!raw || typeof raw.paymentHash !== 'string') continue;
      const paymentHash = normalizeHex(raw.paymentHash);
      this.invoices.set(paymentHash, {
        paymentHash,
        paymentPreimage: normalizeHex(String(raw.paymentPreimage ?? '')),
        invoiceAddress: String(raw.invoiceAddress ?? ''),
        amount: toBigInt(raw.amount),
        description: String(raw.description ?? ''),
        expirySeconds: Number(raw.expirySeconds ?? 0),
        finalExpiryDeltaMs: Number(raw.finalExpiryDeltaMs ?? 0),
        isHold: Boolean(raw.isHold),
        status: String(raw.status ?? 'Open') as FiberInvoiceStatus,
        createdAt: Number(raw.createdAt ?? 0),
        expiresAt: Number(raw.expiresAt ?? 0),
        payerNodeId: typeof raw.payerNodeId === 'string' ? raw.payerNodeId : null,
      });
    }

    this.payouts.clear();
    for (const raw of parsed.payouts ?? []) {
      if (!raw?.payment || typeof raw.payment.paymentHash !== 'string') continue;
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
      this.payouts.set(
        normalizeHex(typeof raw.key === 'string' ? raw.key : payment.paymentHash),
        payment,
      );
    }
  }
}
