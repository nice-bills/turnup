import type {
  FiberInvoiceStatus,
  FiberPaymentStatus,
  Hex,
} from '@turnup/shared';

// ============================================================================
// Fiber Network Node (fnn v0.10.1) JSON-RPC 2.0 Types
// ============================================================================

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: unknown[];
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc?: '2.0';
  id?: number | string | null;
  result?: T;
  error?: JsonRpcErrorObject;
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
  commit_hash?: string;
  pubkey: string;
  features?: string[];
  node_name?: string | null;
  addresses?: string[];
  chain_hash?: string;
  open_channel_auto_accept_min_ckb_funding_amount?: string;
  auto_accept_channel_ckb_funding_amount?: string;
  default_funding_lock_script?: RpcScript;
  tlc_expiry_delta?: string;
  tlc_min_value?: string;
  tlc_fee_proportional_millionths?: string;
  channel_count?: string;
  pending_channel_count?: string;
  peers_count?: string;
  udt_cfg_infos?: unknown;
}

export interface RpcChannelState {
  state_name: string;
  state_flags?: string;
}

export interface RpcChannel {
  channel_id: string;
  is_public?: boolean;
  is_acceptor?: boolean;
  is_one_way?: boolean;
  pubkey?: string;
  state: RpcChannelState | string;
  local_balance: string;
  offered_tlc_balance: string;
  remote_balance: string;
  received_tlc_balance: string;
  pending_tlcs?: unknown[];
  enabled?: boolean;
  tlc_expiry_delta?: string;
  tlc_fee_proportional_millionths?: string;
  failure_detail?: string | null;
}

export interface ListChannelsRpcParams {
  pubkey?: string;
  include_closed?: boolean;
  only_pending?: boolean;
}

export interface ListChannelsResult {
  channels: RpcChannel[];
}

export interface NewInvoiceRpcParams {
  payment_hash?: string;
  payment_preimage?: string;
  amount: string;
  description?: string;
  currency: string;
  expiry?: string;
  final_expiry_delta?: string;
  hash_algorithm?: 'sha256' | 'ckb_hash';
  fallback_address?: string;
  allow_mpp?: boolean;
  allow_trampoline_routing?: boolean;
}

export interface RpcInvoiceData {
  timestamp?: string;
  payment_hash?: string;
  attrs?: unknown[];
}

export interface RpcInvoice {
  currency?: string;
  amount?: string | null;
  signature?: string | null;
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

export interface InvoiceParams {
  payment_hash: string;
}

export interface SettleInvoiceRpcParams {
  payment_hash: string;
  payment_preimage: string;
}

export interface SendPaymentRpcParams {
  target_pubkey?: string;
  amount?: string;
  payment_hash?: string;
  invoice?: string;
  timeout?: string;
  keysend?: boolean;
  custom_records?: Record<string, string>;
  max_fee_amount?: string;
  max_fee_rate?: string;
  dry_run?: boolean;
}

export interface RpcPaymentResult {
  payment_hash: string;
  payment_preimage?: string | null;
  status: FiberPaymentStatus | string;
  created_at?: string;
  last_updated_at?: string;
  failed_error?: string | null;
  fee?: string;
  custom_records?: Record<string, string> | null;
  routers?: unknown[];
}

export interface ConnectPeerRpcParams {
  address?: string;
  pubkey?: string;
  save?: boolean;
}

export interface RpcPeerInfo {
  pubkey: string;
  address?: string;
}

export interface ListPeersResult {
  peers: RpcPeerInfo[];
}

export interface OpenChannelRpcParams {
  pubkey: string;
  funding_amount: string;
  public?: boolean;
  one_way?: boolean;
  commitment_delay_epoch?: string;
  tlc_expiry_delta?: string;
  tlc_fee_proportional_millionths?: string;
}

// ============================================================================
// FiberRpcClient
// ============================================================================

/**
 * Typed JSON-RPC 2.0 client for a `fnn v0.10.1` node.
 *
 * `fnn` uses jsonrpsee positional parameters where each RPC takes a single
 * parameter object, so this client always posts `params: [paramObject]`
 * (or `params: []` for methods with no params).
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

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const id = this.nextId++;
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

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
        body: JSON.stringify(request),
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

  /** Send a single-object RPC call using fnn's positional params convention. */
  callTyped<T = unknown>(method: string, param: object): Promise<T> {
    return this.call<T>(method, [param]);
  }

  nodeInfo(): Promise<NodeInfoResult> {
    return this.call<NodeInfoResult>('node_info', []);
  }

  listChannels(
    params: ListChannelsRpcParams = { include_closed: false },
  ): Promise<ListChannelsResult> {
    return this.call<ListChannelsResult>('list_channels', [params]);
  }

  listPeers(): Promise<ListPeersResult> {
    return this.call<ListPeersResult>('list_peers', []);
  }

  connectPeer(params: ConnectPeerRpcParams): Promise<null> {
    return this.callTyped<null>('connect_peer', params);
  }

  openChannel(params: OpenChannelRpcParams): Promise<{ temporary_channel_id: Hex }> {
    return this.callTyped<{ temporary_channel_id: Hex }>('open_channel', params);
  }

  newInvoice(params: NewInvoiceRpcParams): Promise<NewInvoiceResult> {
    return this.callTyped<NewInvoiceResult>('new_invoice', params);
  }

  getInvoice(paymentHash: string): Promise<GetInvoiceResult> {
    return this.callTyped<GetInvoiceResult>('get_invoice', {
      payment_hash: paymentHash,
    });
  }

  cancelInvoice(paymentHash: string): Promise<GetInvoiceResult> {
    return this.callTyped<GetInvoiceResult>('cancel_invoice', {
      payment_hash: paymentHash,
    });
  }

  settleInvoice(
    paymentHash: string,
    paymentPreimage: string,
  ): Promise<{ status?: FiberInvoiceStatus } | null> {
    const params: SettleInvoiceRpcParams = {
      payment_hash: paymentHash,
      payment_preimage: paymentPreimage,
    };
    return this.callTyped<{ status?: FiberInvoiceStatus } | null>(
      'settle_invoice',
      params,
    );
  }

  sendPayment(params: SendPaymentRpcParams): Promise<RpcPaymentResult> {
    return this.callTyped<RpcPaymentResult>('send_payment', params);
  }

  getPayment(paymentHash: string): Promise<RpcPaymentResult> {
    return this.callTyped<RpcPaymentResult>('get_payment', {
      payment_hash: paymentHash,
    });
  }
}
