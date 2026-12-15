import type { FiberInvoiceStatus, FiberPaymentStatus } from '@turnup/shared';

// ============================================================================
// Fiber Network Node (fnn v0.10.1) JSON-RPC 2.0 Types
// ============================================================================

export interface JsonRpcResponse<T = unknown> {
  jsonrpc?: '2.0';
  id?: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export class FiberRpcError extends Error {
  readonly method: string;
  readonly code: number;
  readonly data?: unknown;

  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`Fiber RPC ${method} failed (${code}): ${message}`);
    this.name = 'FiberRpcError';
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

export interface FiberRpcClientOptions {
  url: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

export interface RpcScript {
  code_hash: string;
  hash_type: string;
  args: string;
}

export interface NodeInfoResult {
  version?: string;
  pubkey: string;
  node_name?: string | null;
  default_funding_lock_script?: RpcScript;
}

export interface RpcChannelState {
  state_name: string;
}

export interface RpcChannel {
  channel_id: string;
  pubkey?: string;
  state: RpcChannelState | string;
  local_balance: string;
  offered_tlc_balance: string;
  remote_balance: string;
  received_tlc_balance: string;
}

export interface ListChannelsRpcParams {
  pubkey?: string;
  include_closed?: boolean;
}

export interface ListChannelsResult {
  channels: RpcChannel[];
}

export interface NewInvoiceRpcParams {
  payment_hash?: string;
  amount: string;
  description?: string;
  currency: string;
  expiry?: string;
  final_expiry_delta?: string;
  hash_algorithm?: 'sha256' | 'ckb_hash';
}

export interface RpcInvoiceData {
  payment_hash?: string;
}

export interface RpcInvoice {
  currency?: string;
  amount?: string | null;
  data?: RpcInvoiceData;
}

export interface NewInvoiceResult {
  invoice_address: string;
  invoice: RpcInvoice;
}

export interface GetInvoiceResult {
  invoice_address: string;
  invoice: RpcInvoice;
  status: FiberInvoiceStatus;
}

export interface SendPaymentRpcParams {
  target_pubkey?: string;
  amount?: string;
  invoice?: string;
  timeout?: string;
  keysend?: boolean;
  custom_records?: Record<string, string>;
}

export interface RpcPaymentResult {
  payment_hash: string;
  payment_preimage?: string | null;
  status: FiberPaymentStatus | string;
  failed_error?: string | null;
  fee?: string;
}

// ============================================================================
// FiberRpcClient
// ============================================================================

/**
 * Typed JSON-RPC 2.0 client for a `fnn v0.10.1` node.
 *
 * `fnn` uses jsonrpsee positional parameters where each RPC takes a single
 * parameter object, so non-array `params` are automatically wrapped as `[params]`.
 */
export class FiberRpcClient {
  readonly url: string;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;

  constructor(urlOrOptions: string | FiberRpcClientOptions) {
    const options: FiberRpcClientOptions =
      typeof urlOrOptions === 'string' ? { url: urlOrOptions } : urlOrOptions;
    if (!options.url) {
      throw new Error('FiberRpcClient requires a non-empty RPC URL');
    }
    this.url = /^https?:\/\//i.test(options.url)
      ? options.url
      : `http://${options.url}`;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.headers = options.headers ?? {};
    this.fetchImpl =
      options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async call<T = unknown>(
    method: string,
    params: unknown[] | object = [],
  ): Promise<T> {
    const positional = Array.isArray(params) ? params : [params];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...this.headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.nextId++,
          method,
          params: positional,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new FiberRpcError(
          method,
          -32000,
          `HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
        );
      }

      const text = await response.text();
      let body: JsonRpcResponse<T>;
      try {
        body = JSON.parse(text) as JsonRpcResponse<T>;
      } catch {
        throw new FiberRpcError(
          method,
          -32700,
          `Invalid JSON-RPC response: ${text.slice(0, 300)}`,
        );
      }

      if (body.error) {
        throw new FiberRpcError(
          method,
          body.error.code,
          body.error.message,
          body.error.data,
        );
      }

      return (body.result === undefined ? null : body.result) as T;
    } catch (error) {
      if (error instanceof FiberRpcError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new FiberRpcError(
          method,
          -32000,
          `Request timed out after ${this.timeoutMs}ms`,
        );
      }
      throw new FiberRpcError(
        method,
        -32000,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  nodeInfo(): Promise<NodeInfoResult> {
    return this.call<NodeInfoResult>('node_info');
  }

  listChannels(
    params: ListChannelsRpcParams = { include_closed: false },
  ): Promise<ListChannelsResult> {
    return this.call<ListChannelsResult>('list_channels', params);
  }

  newInvoice(params: NewInvoiceRpcParams): Promise<NewInvoiceResult> {
    return this.call<NewInvoiceResult>('new_invoice', params);
  }

  getInvoice(paymentHash: string): Promise<GetInvoiceResult> {
    return this.call<GetInvoiceResult>('get_invoice', {
      payment_hash: paymentHash,
    });
  }

  cancelInvoice(paymentHash: string): Promise<GetInvoiceResult> {
    return this.call<GetInvoiceResult>('cancel_invoice', {
      payment_hash: paymentHash,
    });
  }

  settleInvoice(
    paymentHash: string,
    paymentPreimage: string,
  ): Promise<{ status?: FiberInvoiceStatus } | null> {
    return this.call<{ status?: FiberInvoiceStatus } | null>('settle_invoice', {
      payment_hash: paymentHash,
      payment_preimage: paymentPreimage,
    });
  }

  sendPayment(params: SendPaymentRpcParams): Promise<RpcPaymentResult> {
    return this.call<RpcPaymentResult>('send_payment', params);
  }

  getPayment(paymentHash: string): Promise<RpcPaymentResult> {
    return this.call<RpcPaymentResult>('get_payment', {
      payment_hash: paymentHash,
    });
  }
}
