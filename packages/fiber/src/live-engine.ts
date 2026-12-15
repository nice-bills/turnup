import { readFileSync } from 'node:fs';
import {
  MAX_HOLD_TLC_DELTA_MS,
  MIN_HOLD_TLC_DELTA_MS,
  computeHoldFinalExpiryDeltaMs,
  generateHoldSecret,
  normalizeHex,
  parseHexUint,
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
  type RpcPaymentResult,
  type SendPaymentRpcParams,
} from './rpc.js';

export { computeHoldFinalExpiryDeltaMs };

export const DEFAULT_FINAL_EXPIRY_DELTA_MS = MIN_HOLD_TLC_DELTA_MS;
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

export function parsePositiveAmount(value: string, label: string): bigint {
  const amount = BigInt(value);
  if (amount <= 0n) {
    throw new RangeError(`${label} must be positive, got ${value}`);
  }
  return amount;
}

export function validateExpirySeconds(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`expirySeconds must be a positive integer, got ${value}`);
  }
  return value;
}

export function validateFinalExpiryDeltaMs(value: number): number {
  if (!Number.isInteger(value)) {
    throw new RangeError(`finalExpiryDeltaMs must be an integer, got ${value}`);
  }
  if (value < MIN_HOLD_TLC_DELTA_MS || value > MAX_HOLD_TLC_DELTA_MS) {
    throw new RangeError(
      `finalExpiryDeltaMs must be between ${MIN_HOLD_TLC_DELTA_MS} and ${MAX_HOLD_TLC_DELTA_MS}ms, got ${value}`,
    );
  }
  return value;
}

function deriveCurrency(network: ClusterNetwork): FiberCurrency {
  if (network === 'mainnet') return 'Fibb';
  return network === 'testnet' ? 'Fibt' : 'Fibd';
}

function normalizeNetwork(value: unknown): ClusterNetwork {
  return value === 'mainnet' || value === 'testnet' || value === 'devnet'
    ? value
    : 'testnet';
}

function normalizeCurrency(value: unknown, network: ClusterNetwork): FiberCurrency {
  return value === 'Fibb' || value === 'Fibt' || value === 'Fibd'
    ? value
    : deriveCurrency(network);
}

function inferRole(id: string, role: unknown): ClusterNodeRole {
  if (role === 'hub' || role === 'host' || role === 'attendee') return role;
  const lower = id.toLowerCase();
  if (lower === 'hub') return 'hub';
  return lower === 'host' ? 'host' : 'attendee';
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

function toPaymentResult(
  raw: RpcPaymentResult,
  startedAt?: number,
  fallbackHash?: Hex,
): FiberPaymentResult {
  const result: FiberPaymentResult = {
    paymentHash: raw.payment_hash
      ? normalizeHex(raw.payment_hash)
      : (fallbackHash ?? ('0x' as Hex)),
    paymentPreimage: raw.payment_preimage
      ? normalizeHex(raw.payment_preimage)
      : null,
    status: normalizePaymentStatus(raw.status),
    feeShannons: parseHexUint(raw.fee ?? '0x0').toString(),
    latencyMs: startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt),
  };
  if (raw.failed_error) {
    result.failedError = raw.failed_error;
  }
  return result;
}

function disconnectedSnapshot(node: FiberClusterNode): NodeBalanceSnapshot {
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
    if (!/^(?:0x[0-9a-fA-F]+|\d+)$/.test(rawKey)) {
      throw new Error(
        `customRecords key must be a hex u32 (e.g. "0x1") or integer, got "${rawKey}"`,
      );
    }
    const keyHex = `0x${BigInt(rawKey).toString(16)}`;
    encoded[keyHex] = /^0x([0-9a-fA-F]{2})*$/.test(rawValue)
      ? `0x${rawValue.slice(2).toLowerCase()}`
      : `0x${Buffer.from(rawValue, 'utf8').toString('hex')}`;
  }
  return encoded;
}

function normalizeClusterConfig(
  parsed: unknown,
  sourceLabel: string,
): FiberClusterConfig {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Fiber cluster config ${sourceLabel} must be a JSON object`);
  }
  const rawObject = parsed as Record<string, unknown>;
  if (!Array.isArray(rawObject.nodes) || rawObject.nodes.length === 0) {
    throw new Error(
      `Fiber cluster config ${sourceLabel} must contain a non-empty "nodes" array`,
    );
  }

  const network = normalizeNetwork(rawObject.network);
  const currency = normalizeCurrency(rawObject.currency, network);

  const nodes: FiberClusterNode[] = rawObject.nodes.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid node entry at index ${index} in ${sourceLabel}`);
    }
    const raw = item as Record<string, unknown>;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) {
      throw new Error(`Node entry at index ${index} in ${sourceLabel} is missing "id"`);
    }
    const rpcUrl = typeof raw.rpcUrl === 'string' ? raw.rpcUrl.trim() : '';
    if (!rpcUrl) {
      throw new Error(`Node "${id}" in ${sourceLabel} is missing "rpcUrl"`);
    }
    const node: FiberClusterNode = {
      id,
      name:
        typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim()
          : id.charAt(0).toUpperCase() + id.slice(1),
      role: inferRole(id, raw.role),
      rpcUrl,
      pubkey:
        typeof raw.pubkey === 'string' && raw.pubkey.trim()
          ? normalizeHex(raw.pubkey)
          : ('0x' as Hex),
      ckbAddress: typeof raw.ckbAddress === 'string' ? raw.ckbAddress : '',
    };
    if (typeof raw.baseDir === 'string') node.baseDir = raw.baseDir;
    if (typeof raw.rpcPort === 'number') node.rpcPort = raw.rpcPort;
    if (typeof raw.p2pPort === 'number') node.p2pPort = raw.p2pPort;
    return node;
  });

  const config: FiberClusterConfig = { network, currency, nodes };
  if (typeof rawObject.ckbRpcUrl === 'string') config.ckbRpcUrl = rawObject.ckbRpcUrl;
  if (typeof rawObject.generatedAt === 'string') config.generatedAt = rawObject.generatedAt;
  return config;
}

/**
 * Load and validate a cluster config written by `scripts/setup-channels.mjs`
 * into the structure used by LiveFiberEngine.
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
    return this.clientFor(this.hubNode.id);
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
    const amount = parsePositiveAmount(params.amountShannons, 'Hold invoice amount');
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
    const amount = parsePositiveAmount(params.amountShannons, 'Standard invoice amount');
    const expirySeconds = validateExpirySeconds(
      params.expirySeconds ?? DEFAULT_STANDARD_EXPIRY_SECONDS,
    );
    const createdAt = Date.now();

    // Standard invoice: omit BOTH payment_hash and payment_preimage so fnn
    // generates the preimage and auto-settles the invoice when paid.
    const result = await this.hubClient.newInvoice({
      currency: this.currency,
      amount: toHexUint(amount),
      description: params.description,
      expiry: toHexUint(expirySeconds),
    });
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

  private async payInvoiceFromNode(
    params: {
      payerNodeId: string;
      invoiceAddress: string;
      paymentHash: Hex;
    },
    opts: { timeoutSeconds: number; acceptReceived: boolean },
  ): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    const payerClient = this.clientFor(params.payerNodeId);
    const sendResult = await payerClient.sendPayment({
      invoice: params.invoiceAddress,
      timeout: toHexUint(opts.timeoutSeconds),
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
        // Keep best-effort Open status if invoice lookup also fails.
      }
      return { status: invoiceStatus, paymentStatus: 'Failed' };
    }

    const paymentStatus: FiberPaymentStatus =
      rawPaymentStatus === 'Created' ? 'Inflight' : rawPaymentStatus;

    const deadline = Date.now() + this.holdPollTimeoutMs;
    for (;;) {
      const invoice = await this.hubClient.getInvoice(params.paymentHash);
      const status = normalizeInvoiceStatus(invoice.status);
      if (opts.acceptReceived && status === 'Received') {
        return { status, paymentStatus };
      }
      if (status === 'Paid') {
        return { status, paymentStatus: 'Success' };
      }
      if (status === 'Cancelled' || status === 'Expired') {
        return { status, paymentStatus: 'Failed' };
      }

      try {
        const payment = await payerClient.getPayment(params.paymentHash);
        if (payment && normalizePaymentStatus(payment.status) === 'Failed') {
          return { status, paymentStatus: 'Failed' };
        }
      } catch (err) {
        if (!(err instanceof FiberRpcError)) throw err;
      }

      if (Date.now() >= deadline) {
        const label = opts.acceptReceived ? 'Hold Invoice' : 'standard invoice';
        const target = opts.acceptReceived ? 'Received' : 'Paid';
        throw new Error(
          `Timed out waiting for ${label} ${params.paymentHash} to be ${target} (last status: ${status})`,
        );
      }
      await sleep(this.pollIntervalMs);
    }
  }

  payHoldInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    return this.payInvoiceFromNode(params, {
      timeoutSeconds: HOLD_PAYMENT_TIMEOUT_SECONDS,
      acceptReceived: true,
    });
  }

  payStandardInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: FiberPaymentStatus }> {
    return this.payInvoiceFromNode(params, {
      timeoutSeconds: PAYOUT_PAYMENT_TIMEOUT_SECONDS,
      acceptReceived: false,
    });
  }

  async getInvoiceStatus(paymentHash: Hex): Promise<FiberInvoiceStatus> {
    const invoice = await this.hubClient.getInvoice(paymentHash);
    return normalizeInvoiceStatus(invoice.status);
  }

  async getPaymentStatus(paymentHash: Hex): Promise<FiberPaymentResult | null> {
    let payment: RpcPaymentResult;
    try {
      payment = await this.hubClient.getPayment(paymentHash);
    } catch (error) {
      if (error instanceof FiberRpcError) return null;
      throw error;
    }
    if (!payment || typeof payment.payment_hash !== 'string') {
      return null;
    }
    return toPaymentResult(payment);
  }

  async cancelHoldInvoice(
    paymentHash: Hex,
  ): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const startedAt = Date.now();
    try {
      const result = await this.hubClient.cancelInvoice(paymentHash);
      const status = result?.status
        ? normalizeInvoiceStatus(result.status)
        : 'Cancelled';
      return { status, latencyMs: Math.max(0, Date.now() - startedAt) };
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
    const status = result?.status ? normalizeInvoiceStatus(result.status) : 'Paid';
    return { status, latencyMs: Math.max(0, Date.now() - startedAt) };
  }

  async sendPayout(params: {
    targetPubkey: Hex;
    amountShannons: string;
    customRecords?: Record<string, string>;
    onDispatched?: (paymentHash: Hex) => void;
  }): Promise<FiberPaymentResult> {
    const amount = parsePositiveAmount(params.amountShannons, 'Payout amount');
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

    return toPaymentResult(last, startedAt, paymentHash);
  }

  async getClusterSnapshot(): Promise<NodeBalanceSnapshot[]> {
    return Promise.all(
      this.config.nodes.map(async (node): Promise<NodeBalanceSnapshot> => {
        const client = this.clients.get(node.id);
        if (!client) return disconnectedSnapshot(node);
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
            pubkey: info.pubkey ? normalizeHex(info.pubkey) : node.pubkey,
            localBalanceShannons: local.toString(),
            remoteBalanceShannons: remote.toString(),
            pendingHoldShannons: pending.toString(),
            channelCount: channels.length,
            connected: true,
          };
        } catch {
          return disconnectedSnapshot(node);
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
