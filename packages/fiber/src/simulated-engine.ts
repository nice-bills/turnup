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
} from '@turnup/shared';
import {
  DEFAULT_FINAL_EXPIRY_DELTA_MS,
  DEFAULT_HOLD_EXPIRY_SECONDS,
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

export class SimulatedFiberEngine implements FiberEngine {
  readonly mode = 'simulated' as const;
  readonly currency: FiberCurrency;

  private readonly nodes = new Map<string, SimNode>();
  private readonly nodeOrder: string[] = [];
  private readonly channels = new Map<string, SimChannel>();
  private readonly invoices = new Map<string, SimInvoice>();

  constructor(options: SimulatedFiberEngineOptions = {}) {
    this.currency = options.currency ?? 'Fibd';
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

  async getInvoiceStatus(paymentHash: Hex): Promise<FiberInvoiceStatus> {
    return this.getInvoice(paymentHash).status;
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
  }): Promise<FiberPaymentResult> {
    const startedAt = Date.now();
    const amount = BigInt(params.amountShannons);
    if (amount <= 0n) {
      throw new RangeError(
        `Payout amount must be positive, got ${params.amountShannons}`,
      );
    }
    const { paymentHash, paymentPreimage } = generateHoldSecret();
    const targetKey = normalizeHex(params.targetPubkey).toLowerCase();
    let target: SimNode | undefined;
    for (const node of this.nodes.values()) {
      if (node.pubkey.toLowerCase() === targetKey) {
        target = node;
        break;
      }
    }

    if (!target || target.role === 'hub') {
      return {
        paymentHash,
        paymentPreimage: null,
        status: 'Failed',
        feeShannons: '0',
        latencyMs: Math.max(0, Date.now() - startedAt),
        failedError: `No simulated Fiber route to pubkey ${params.targetPubkey}`,
      };
    }

    const channel = this.channelFor(target.id);
    if (channel.hubLocal < amount) {
      return {
        paymentHash,
        paymentPreimage: null,
        status: 'Failed',
        feeShannons: '0',
        latencyMs: Math.max(0, Date.now() - startedAt),
        failedError: 'Insufficient Hub outbound channel liquidity',
      };
    }

    // Direct hub -> target channel keysend: no intermediate hop, zero fee.
    channel.hubLocal -= amount;
    channel.peerLocal += amount;

    return {
      paymentHash,
      paymentPreimage,
      status: 'Success',
      feeShannons: '0',
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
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
}
