import { readFileSync } from 'node:fs';
import {
  MAX_HOLD_TLC_DELTA_MS,
  MIN_HOLD_TLC_DELTA_MS,
  SETTLE_TLC_BUFFER_MS,
  generateHoldSecret,
  toHexUint,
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
  FiberRpcClient,
  FiberRpcError,
  type NewInvoiceRpcParams,
  type SendPaymentRpcParams,
} from './rpc.js';

export const MIN_FINAL_EXPIRY_DELTA_MS = MIN_HOLD_TLC_DELTA_MS; // 16 hours
export const MAX_FINAL_EXPIRY_DELTA_MS = MAX_HOLD_TLC_DELTA_MS; // 14 days
export const DEFAULT_FINAL_EXPIRY_DELTA_MS = MIN_FINAL_EXPIRY_DELTA_MS;
/** 10 minute payment window by default for Hold Invoices. */
export const DEFAULT_HOLD_EXPIRY_SECONDS = 600;
/** Default expiry for standard invoices (e.g. sponsor pool funding): 10 minutes. */
export const DEFAULT_STANDARD_EXPIRY_SECONDS = 600;

/** fnn send_payment timeout for a payer paying a Hold Invoice: 120 seconds */
export const HOLD_PAYMENT_TIMEOUT_SECONDS = 0x78;
/** fnn send_payment timeout for an instant keysend payout: 60 seconds */
export const PAYOUT_PAYMENT_TIMEOUT_SECONDS = 0x3c;

export type ClusterNetwork = 'testnet' | 'mainnet' | 'devnet';
export type ClusterNodeRole = 'hub' | 'host' | 'attendee';

export interface FiberClusterNode {
  id: string;
  name: string;
  role: ClusterNodeRole;
  rpcUrl: string;
  pubkey: Hex;
  ckbAddress: string;
  baseDir?: string;
  rpcPort?: number;
  p2pPort?: number;
}

export interface FiberClusterConfig {
  network: ClusterNetwork;
  currency: FiberCurrency;
  ckbRpcUrl?: string;
  generatedAt?: string;
  nodes: FiberClusterNode[];
}

export interface LiveFiberEngineOptions {
  fetch?: typeof fetch;
  rpcTimeoutMs?: number;
  pollIntervalMs?: number;
  holdPollTimeoutMs?: number;
  paymentPollTimeoutMs?: number;
}

export function normalizeHex(value: string): Hex {
  const trimmed = value.trim();
  const body =
    trimmed.startsWith('0x') || trimmed.startsWith('0X')
      ? trimmed.slice(2)
      : trimmed;
  return `0x${body.toLowerCase()}`;
}

export function normalizePubkey(value: string): Hex {
  return normalizeHex(value);
}

export function parseHexUint(value: string | number | bigint | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  const trimmed = value.trim();
  if (trimmed === '') return 0n;
  if (trimmed.startsWith('0x') || trimmed.startsWith('0X')) {
    return BigInt(`0x${trimmed.slice(2)}`);
  }
  return BigInt(trimmed);
}

export function validateFinalExpiryDeltaMs(value: number): number {
  if (!Number.isInteger(value)) {
    throw new RangeError(`finalExpiryDeltaMs must be an integer, got ${value}`);
  }
  if (value < MIN_FINAL_EXPIRY_DELTA_MS || value > MAX_FINAL_EXPIRY_DELTA_MS) {
    throw new RangeError(
      `finalExpiryDeltaMs must be between ${MIN_FINAL_EXPIRY_DELTA_MS} and ${MAX_FINAL_EXPIRY_DELTA_MS}ms, got ${value}`,
    );
  }
  return value;
}

/**
 * Compute the `final_expiry_delta` for a Hold Invoice locked until the event's
 * check-in cutoff plus the settlement buffer (so the TLC stays valid long
 * enough to settle no-shows after cutoff).
 *
 * - Rejects cutoffs more than 14 days away (fnn's max delta).
 * - Clamps the lower bound to fnn's 16-hour minimum.
 */
export function computeHoldFinalExpiryDeltaMs(
  checkinCutoffAt: number,
  nowMs: number = Date.now(),
): number {
  if (!Number.isFinite(checkinCutoffAt)) {
    throw new RangeError(`checkinCutoffAt must be a finite timestamp, got ${checkinCutoffAt}`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`nowMs must be a finite timestamp, got ${nowMs}`);
  }
  const rawDelta = Math.trunc(checkinCutoffAt + SETTLE_TLC_BUFFER_MS - nowMs);
  if (rawDelta > MAX_HOLD_TLC_DELTA_MS) {
    throw new RangeError(
      'Event cutoff is more than 14 days away; open Hold Invoice within 14 days of cutoff',
    );
  }
  if (rawDelta < MIN_HOLD_TLC_DELTA_MS) {
    return MIN_HOLD_TLC_DELTA_MS;
  }
  return rawDelta;
}

function validateExpirySeconds(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`expirySeconds must be a positive integer, got ${value}`);
  }
  return value;
}

function deriveCurrency(network: ClusterNetwork): FiberCurrency {
  switch (network) {
    case 'mainnet':
      return 'Fibb';
    case 'testnet':
      return 'Fibt';
    default:
      return 'Fibd';
  }
}

function normalizeNetwork(value: unknown): ClusterNetwork {
  if (value === 'mainnet' || value === 'testnet' || value === 'devnet') {
    return value;
  }
  return 'testnet';
}

function normalizeCurrency(value: unknown, network: ClusterNetwork): FiberCurrency {
  if (value === 'Fibb' || value === 'Fibt' || value === 'Fibd') {
    return value;
  }
  return deriveCurrency(network);
}

function inferRole(id: string, role: unknown): ClusterNodeRole {
  if (role === 'hub' || role === 'host' || role === 'attendee') {
    return role;
  }
  const lower = id.toLowerCase();
  if (lower === 'hub') return 'hub';
  if (lower === 'host') return 'host';
  return 'attendee';
}

function normalizePaymentStatus(status: string): FiberPaymentStatus {
  switch (status) {
    case 'Created':
    case 'Inflight':
    case 'Success':
    case 'Failed':
      return status;
    default:
      return 'Failed';
  }
}

function normalizeInvoiceStatus(status: string): FiberInvoiceStatus {
  switch (status) {
    case 'Open':
    case 'Received':
    case 'Paid':
    case 'Cancelled':
    case 'Expired':
      return status;
    default:
      throw new Error(`Unknown Fiber invoice status: ${status}`);
  }
}

/**
 * Encode custom records for fnn's `PaymentCustomRecords`:
 * hex u32 keys -> `0x`-prefixed hex bytes of the UTF-8 string value.
 * Values already supplied as `0x`-prefixed even-length hex are preserved.
 */
export function encodeCustomRecords(
  records?: Record<string, string>,
): Record<string, string> | undefined {
  if (!records) return undefined;
  const encoded: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(records)) {
    let keyHex: string;
    if (/^0x[0-9a-fA-F]+$/.test(rawKey)) {
      keyHex = `0x${BigInt(rawKey).toString(16)}`;
    } else if (/^\d+$/.test(rawKey)) {
      keyHex = `0x${BigInt(rawKey).toString(16)}`;
    } else {
      throw new Error(
        `customRecords key must be a hex u32 (e.g. "0x1") or integer, got "${rawKey}"`,
      );
    }

    const valueHex =
      /^0x([0-9a-fA-F]{2})*$/.test(rawValue)
        ? `0x${rawValue.slice(2).toLowerCase()}`
        : `0x${Buffer.from(rawValue, 'utf8').toString('hex')}`;
    encoded[keyHex] = valueHex;
  }
  return encoded;
}

function normalizeClusterConfig(
  parsed: unknown,
  sourceLabel: string,
): FiberClusterConfig {
  let rawNodes: unknown[];
  let rawObject: Record<string, unknown> = {};
  if (Array.isArray(parsed)) {
    rawNodes = parsed;
  } else if (parsed && typeof parsed === 'object') {
    rawObject = parsed as Record<string, unknown>;
    const candidate = rawObject.nodes ?? rawObject.participants;
    if (Array.isArray(candidate)) {
      rawNodes = candidate;
    } else if (candidate && typeof candidate === 'object') {
      rawNodes = Object.entries(candidate as Record<string, unknown>).map(
        ([id, value]) => {
          if (value && typeof value === 'object') {
            return { id, ...(value as Record<string, unknown>) };
          }
          return { id, rpcUrl: value };
        },
      );
    } else {
      throw new Error(
        `Fiber cluster config ${sourceLabel} must contain a "nodes" array`,
      );
    }
  } else {
    throw new Error(
      `Fiber cluster config ${sourceLabel} must be a JSON object or array`,
    );
  }

  if (rawNodes.length === 0) {
    throw new Error(`Fiber cluster config ${sourceLabel} has no nodes`);
  }

  const network = normalizeNetwork(rawObject.network ?? rawObject.chain);
  const currency = normalizeCurrency(rawObject.currency, network);

  const nodes: FiberClusterNode[] = rawNodes.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new Error(
        `Invalid node entry at index ${index} in ${sourceLabel}`,
      );
    }
    const raw = item as Record<string, unknown>;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    if (!id) {
      throw new Error(
        `Node entry at index ${index} in ${sourceLabel} is missing "id"`,
      );
    }
    const rpcUrl =
      typeof raw.rpcUrl === 'string' && raw.rpcUrl.trim()
        ? raw.rpcUrl.trim()
        : typeof raw.rpc_url === 'string' && raw.rpc_url.trim()
          ? raw.rpc_url.trim()
          : '';
    if (!rpcUrl) {
      throw new Error(`Node "${id}" in ${sourceLabel} is missing "rpcUrl"`);
    }
    const pubkey =
      typeof raw.pubkey === 'string' && raw.pubkey.trim()
        ? normalizePubkey(raw.pubkey)
        : ('0x' as Hex);
    const node: FiberClusterNode = {
      id,
      name:
        typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim()
          : id.charAt(0).toUpperCase() + id.slice(1),
      role: inferRole(id, raw.role),
      rpcUrl,
      pubkey,
      ckbAddress:
        typeof raw.ckbAddress === 'string'
          ? raw.ckbAddress
          : typeof raw.ckb_address === 'string'
            ? raw.ckb_address
            : '',
    };
    if (typeof raw.baseDir === 'string') node.baseDir = raw.baseDir;
    if (typeof raw.rpcPort === 'number') node.rpcPort = raw.rpcPort;
    if (typeof raw.p2pPort === 'number') node.p2pPort = raw.p2pPort;
    return node;
  });

  const config: FiberClusterConfig = {
    network,
    currency,
    nodes,
  };
  if (typeof rawObject.ckbRpcUrl === 'string') config.ckbRpcUrl = rawObject.ckbRpcUrl;
  if (typeof rawObject.generatedAt === 'string') config.generatedAt = rawObject.generatedAt;
  return config;
}

/**
 * Load and validate a cluster config written by `scripts/setup-channels.mjs`
 * (or by tests / local tooling) into the structure used by LiveFiberEngine.
 */
export function loadClusterConfig(path: string): FiberClusterConfig {
  const rawText = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `Failed to parse Fiber cluster config ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return normalizeClusterConfig(parsed, path);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// LiveFiberEngine — drives a real multi-node fnn cluster over JSON-RPC
// ============================================================================

export class LiveFiberEngine implements FiberEngine {
  readonly mode = 'live' as const;
  readonly currency: FiberCurrency;

  private readonly config: FiberClusterConfig;
  private readonly clients = new Map<string, FiberRpcClient>();
  private readonly hubNode: FiberClusterNode;
  private readonly pollIntervalMs: number;
  private readonly holdPollTimeoutMs: number;
  private readonly paymentPollTimeoutMs: number;

  constructor(
    configOrPath: string | FiberClusterConfig,
    options: LiveFiberEngineOptions = {},
  ) {
    const config =
      typeof configOrPath === 'string'
        ? loadClusterConfig(configOrPath)
        : normalizeClusterConfig(configOrPath, '<config>');
    if (!config.nodes || config.nodes.length === 0) {
      throw new Error('LiveFiberEngine requires at least one cluster node');
    }
    this.config = config;
    this.currency = config.currency ?? deriveCurrency(config.network);
    this.pollIntervalMs = options.pollIntervalMs ?? 100;
    this.holdPollTimeoutMs = options.holdPollTimeoutMs ?? 30_000;
    this.paymentPollTimeoutMs = options.paymentPollTimeoutMs ?? 65_000;

    const hub =
      config.nodes.find((node) => node.id === 'hub') ??
      config.nodes.find((node) => node.role === 'hub');
    if (!hub) {
      throw new Error('LiveFiberEngine cluster config must include a "hub" node');
    }
    this.hubNode = hub;

    for (const node of config.nodes) {
      this.clients.set(
        node.id,
        new FiberRpcClient({
          url: node.rpcUrl,
          timeoutMs: options.rpcTimeoutMs ?? 15_000,
          fetch: options.fetch,
        }),
      );
    }
  }

  private get hubClient(): FiberRpcClient {
    const client = this.clients.get(this.hubNode.id);
    if (!client) throw new Error('Hub RPC client not initialized');
    return client;
  }

  private clientFor(nodeId: string): FiberRpcClient {
    const client = this.clients.get(nodeId);
    if (!client) {
      throw new Error(`Unknown Fiber cluster node: ${nodeId}`);
    }
    return client;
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
    const expirySeconds = validateExpirySeconds(
      params.expirySeconds ?? DEFAULT_HOLD_EXPIRY_SECONDS,
    );
    const finalExpiryDeltaMs = validateFinalExpiryDeltaMs(
      params.finalExpiryDeltaMs ?? DEFAULT_FINAL_EXPIRY_DELTA_MS,
    );

    const { paymentPreimage, paymentHash } = generateHoldSecret();
    const createdAt = Date.now();

    // Hold Invoice: supply payment_hash and OMIT payment_preimage.
    const newInvoiceParams: NewInvoiceRpcParams = {
      payment_hash: paymentHash,
      hash_algorithm: 'sha256',
      currency: this.currency,
      amount: toHexUint(amount),
      description: params.description,
      expiry: toHexUint(expirySeconds),
      final_expiry_delta: toHexUint(finalExpiryDeltaMs),
    };

    const result = await this.hubClient.newInvoice(newInvoiceParams);
    if (!result || typeof result.invoice_address !== 'string') {
      throw new Error('fnn new_invoice returned no invoice_address');
    }

    return {
      paymentHash,
      paymentPreimage,
      invoiceAddress: result.invoice_address,
      amountShannons: amount.toString(),
      status: 'Open',
      expiresAt: createdAt + expirySeconds * 1000,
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
    const expirySeconds = validateExpirySeconds(
      params.expirySeconds ?? DEFAULT_STANDARD_EXPIRY_SECONDS,
    );
    const createdAt = Date.now();

    // Standard invoice: omit BOTH payment_hash and payment_preimage so fnn
    // generates the preimage and auto-settles the invoice when paid.
    const newInvoiceParams: NewInvoiceRpcParams = {
      currency: this.currency,
      amount: toHexUint(amount),
      description: params.description,
      expiry: toHexUint(expirySeconds),
    };

    const result = await this.hubClient.newInvoice(newInvoiceParams);
    if (!result || typeof result.invoice_address !== 'string') {
      throw new Error('fnn new_invoice returned no invoice_address');
    }
    const rawPaymentHash = result.invoice?.data?.payment_hash;
    if (typeof rawPaymentHash !== 'string' || rawPaymentHash.trim() === '') {
      throw new Error('fnn new_invoice returned no invoice.data.payment_hash');
    }

    return {
      paymentHash: normalizeHex(rawPaymentHash),
      invoiceAddress: result.invoice_address,
      amountShannons: amount.toString(),
      status: 'Open',
      expiresAt: createdAt + expirySeconds * 1000,
    };
  }

  async payHoldInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    const payerClient = this.clientFor(params.payerNodeId);
    const sendResult = await payerClient.sendPayment({
      invoice: params.invoiceAddress,
      timeout: toHexUint(HOLD_PAYMENT_TIMEOUT_SECONDS),
    });

    const rawPaymentStatus =
      typeof sendResult.status === 'string'
        ? normalizePaymentStatus(sendResult.status)
        : 'Inflight';
    if (rawPaymentStatus === 'Failed') {
      let invoiceStatus: FiberInvoiceStatus = 'Open';
      try {
        invoiceStatus = normalizeInvoiceStatus(
          (await this.hubClient.getInvoice(params.paymentHash)).status,
        );
      } catch {
        // Keep the best-effort Open status if the invoice lookup also fails.
      }
      return { status: invoiceStatus, paymentStatus: 'Failed' };
    }

    const paymentStatus: FiberPaymentStatus =
      rawPaymentStatus === 'Created' ? 'Inflight' : rawPaymentStatus;

    const deadline = Date.now() + this.holdPollTimeoutMs;
    for (;;) {
      const invoice = await this.hubClient.getInvoice(params.paymentHash);
      const status = normalizeInvoiceStatus(invoice.status);
      if (status === 'Received') {
        return { status, paymentStatus };
      }
      if (status === 'Paid') {
        return { status, paymentStatus: 'Success' };
      }
      if (status === 'Cancelled' || status === 'Expired') {
        return { status, paymentStatus: 'Failed' };
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for Hold Invoice ${params.paymentHash} to be Received (last status: ${status})`,
        );
      }
      await sleep(this.pollIntervalMs);
    }
  }

  async payStandardInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    const payerClient = this.clientFor(params.payerNodeId);
    const sendResult = await payerClient.sendPayment({
      invoice: params.invoiceAddress,
      timeout: toHexUint(PAYOUT_PAYMENT_TIMEOUT_SECONDS),
    });

    const rawPaymentStatus =
      typeof sendResult.status === 'string'
        ? normalizePaymentStatus(sendResult.status)
        : 'Inflight';
    if (rawPaymentStatus === 'Failed') {
      let invoiceStatus: FiberInvoiceStatus = 'Open';
      try {
        invoiceStatus = normalizeInvoiceStatus(
          (await this.hubClient.getInvoice(params.paymentHash)).status,
        );
      } catch {
        // Keep best-effort Open status if the invoice lookup also fails.
      }
      return { status: invoiceStatus, paymentStatus: 'Failed' };
    }

    const deadline = Date.now() + this.holdPollTimeoutMs;
    for (;;) {
      const invoice = await this.hubClient.getInvoice(params.paymentHash);
      const status = normalizeInvoiceStatus(invoice.status);
      if (status === 'Paid') {
        return { status, paymentStatus: 'Success' };
      }
      if (status === 'Cancelled' || status === 'Expired') {
        return { status, paymentStatus: 'Failed' };
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for standard invoice ${params.paymentHash} to be Paid (last status: ${status})`,
        );
      }
      await sleep(this.pollIntervalMs);
    }
  }

  async getInvoiceStatus(paymentHash: Hex): Promise<FiberInvoiceStatus> {
    const invoice = await this.hubClient.getInvoice(paymentHash);
    return normalizeInvoiceStatus(invoice.status);
  }

  async getPaymentStatus(paymentHash: Hex): Promise<FiberPaymentResult | null> {
    let payment;
    try {
      payment = await this.hubClient.getPayment(paymentHash);
    } catch (error) {
      if (error instanceof FiberRpcError) {
        return null;
      }
      throw error;
    }
    if (!payment || typeof payment.payment_hash !== 'string') {
      return null;
    }
    const result: FiberPaymentResult = {
      paymentHash: normalizeHex(payment.payment_hash),
      paymentPreimage: payment.payment_preimage
        ? normalizeHex(payment.payment_preimage)
        : null,
      status: normalizePaymentStatus(payment.status),
      feeShannons: parseHexUint(payment.fee ?? '0x0').toString(),
      latencyMs: 0,
    };
    if (payment.failed_error) {
      result.failedError = payment.failed_error;
    }
    return result;
  }

  async cancelHoldInvoice(
    paymentHash: Hex,
  ): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const startedAt = Date.now();
    try {
      const result = await this.hubClient.cancelInvoice(paymentHash);
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const status = result?.status
        ? normalizeInvoiceStatus(result.status)
        : 'Cancelled';
      return { status, latencyMs };
    } catch (error) {
      // fnn returns an error when cancelling an already-cancelled invoice.
      // Treat it idempotently as a successful Cancelled result.
      if (
        error instanceof FiberRpcError &&
        error.message.toLowerCase().includes('invoicealreadycancelled')
      ) {
        return { status: 'Cancelled', latencyMs: Math.max(0, Date.now() - startedAt) };
      }
      throw error;
    }
  }

  async settleHoldInvoice(params: {
    paymentHash: Hex;
    paymentPreimage: Hex;
  }): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const startedAt = Date.now();
    const result = await this.hubClient.settleInvoice(
      params.paymentHash,
      params.paymentPreimage,
    );
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const status = result?.status
      ? normalizeInvoiceStatus(result.status)
      : 'Paid';
    return { status, latencyMs };
  }

  async sendPayout(params: {
    targetPubkey: Hex;
    amountShannons: string;
    customRecords?: Record<string, string>;
    onDispatched?: (paymentHash: Hex) => void;
  }): Promise<FiberPaymentResult> {
    const amount = BigInt(params.amountShannons);
    if (amount <= 0n) {
      throw new RangeError(
        `Payout amount must be positive, got ${params.amountShannons}`,
      );
    }

    const customRecords = encodeCustomRecords(params.customRecords);
    const sendParams: SendPaymentRpcParams = {
      target_pubkey: params.targetPubkey,
      amount: toHexUint(amount),
      keysend: true,
      timeout: toHexUint(PAYOUT_PAYMENT_TIMEOUT_SECONDS),
    };
    if (customRecords !== undefined) {
      sendParams.custom_records = customRecords;
    }

    const startedAt = Date.now();
    let last = await this.hubClient.sendPayment(sendParams);
    const paymentHash = normalizeHex(last.payment_hash);
    params.onDispatched?.(paymentHash);
    const deadline = startedAt + this.paymentPollTimeoutMs;

    while (last.status !== 'Success' && last.status !== 'Failed') {
      if (Date.now() >= deadline) {
        return {
          paymentHash,
          paymentPreimage: null,
          status: 'Inflight',
          feeShannons: '0',
          latencyMs: Math.max(0, Date.now() - startedAt),
          failedError: `Timed out waiting for payout payment ${paymentHash} (still inflight)`,
        };
      }
      await sleep(this.pollIntervalMs);
      try {
        last = await this.hubClient.getPayment(paymentHash);
      } catch (err) {
        return {
          paymentHash,
          paymentPreimage: null,
          status: 'Inflight',
          feeShannons: '0',
          latencyMs: Math.max(0, Date.now() - startedAt),
          failedError: `Poll error after dispatch for ${paymentHash}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }

    const status = normalizePaymentStatus(last.status);
    const result: FiberPaymentResult = {
      paymentHash: last.payment_hash
        ? normalizeHex(last.payment_hash)
        : paymentHash,
      paymentPreimage: last.payment_preimage
        ? normalizeHex(last.payment_preimage)
        : null,
      status,
      feeShannons: parseHexUint(last.fee ?? '0x0').toString(),
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
    if (last.failed_error) {
      result.failedError = last.failed_error;
    }
    return result;
  }

  async getClusterSnapshot(): Promise<NodeBalanceSnapshot[]> {
    return Promise.all(
      this.config.nodes.map(async (node): Promise<NodeBalanceSnapshot> => {
        const client = this.clients.get(node.id);
        if (!client) {
          return {
            nodeId: node.id,
            name: node.name,
            role: node.role,
            pubkey: node.pubkey,
            localBalanceShannons: '0',
            remoteBalanceShannons: '0',
            pendingHoldShannons: '0',
            channelCount: 0,
            connected: false,
          };
        }
        try {
          const info = await client.nodeInfo();
          const listed = await client.listChannels({ include_closed: false });
          const channels = listed.channels ?? [];
          let local = 0n;
          let remote = 0n;
          let pending = 0n;
          for (const channel of channels) {
            local += parseHexUint(channel.local_balance);
            remote += parseHexUint(channel.remote_balance);
            pending +=
              parseHexUint(channel.offered_tlc_balance) +
              parseHexUint(channel.received_tlc_balance);
          }
          return {
            nodeId: node.id,
            name: node.name,
            role: node.role,
            pubkey: info.pubkey ? normalizePubkey(info.pubkey) : node.pubkey,
            localBalanceShannons: local.toString(),
            remoteBalanceShannons: remote.toString(),
            pendingHoldShannons: pending.toString(),
            channelCount: channels.length,
            connected: true,
          };
        } catch {
          return {
            nodeId: node.id,
            name: node.name,
            role: node.role,
            pubkey: node.pubkey,
            localBalanceShannons: '0',
            remoteBalanceShannons: '0',
            pendingHoldShannons: '0',
            channelCount: 0,
            connected: false,
          };
        }
      }),
    );
  }

  getParticipants(): DemoParticipant[] {
    return this.config.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      role: node.role,
      pubkey: node.pubkey,
      ckbAddress: node.ckbAddress,
      rpcUrl: node.rpcUrl,
    }));
  }
}
