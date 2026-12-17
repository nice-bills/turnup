// ============================================================================
// Turnup CKB L1 Clients: Live Testnet (@ckb-ccc/core) + Deterministic Offline
// ============================================================================

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ccc } from '@ckb-ccc/core';
import { sha256Hex } from '@turnup/shared';
import type {
  CkbAnchorEventParams,
  CkbClient,
  CkbFinalizeEventParams,
  CkbTxReceipt,
  CkbUpdateReputationParams,
  Hex,
} from '@turnup/shared';
import {
  STATUS_SETTLED,
  ZERO_HASH,
  buildEventCreationCellData,
  buildEventTypeArgs,
  buildFinalizedEventCellData,
  buildReputationCellData,
  buildReputationTypeArgs,
  bytesToHex,
  decodeEventCellData,
  decodeReputationCellData,
  encodeEventCellData,
  encodeReputationCellData,
  hexToBytes,
  validateEventCreation,
  validateReputationCreation,
  validateReputationUpdate,
} from './codec.js';

export const DEFAULT_TESTNET_RPC_URL = 'https://testnet.ckbapp.dev/';
export const TESTNET_FALLBACK_RPC_URL = 'https://testnet.ckb.dev/';
export const EXPLORER_TX_BASE_URL = 'https://pudge.explorer.nervos.org/transaction/';

export type LiveCkbMode = 'testnet' | 'devnet';

export interface CkbDeploymentConfig {
  network?: 'testnet' | string;
  codeHash: Hex;
  hashType?: 'data' | 'data1' | 'data2' | 'type';
  depOutPoint: {
    txHash: Hex;
    index: number | string;
  };
  deployerAddress?: string | null;
  deployedAt?: string;
  binarySize?: number;
  txHash?: Hex;
  explorerUrl?: string;
}

export interface LiveCkbClientOptions {
  privateKey?: Hex;
  rpcUrl?: string;
  mode?: LiveCkbMode;
  deploymentConfig?: CkbDeploymentConfig | null;
  deploymentConfigPath?: string;
  waitForConfirmationMs?: number;
  /**
   * When true (default), wait for on-chain block confirmation after each broadcast.
   * When false, return right after mempool broadcast (~1s) and await the prior
   * broadcast only before building a subsequent transaction.
   */
  confirmImmediately?: boolean;
}

export interface CreateCkbClientOptions extends Omit<LiveCkbClientOptions, 'mode'> {
  mode?: 'testnet' | 'devnet' | 'offline';
}

export function resolvePrivateKey(
  explicit?: Hex,
  options: { includeGenericEnv?: boolean } = {},
): Hex | undefined {
  const explicitTurnupMode = process.env.TURNUP_CKB_MODE?.toLowerCase();
  const allowGeneric =
    options.includeGenericEnv ??
    (explicitTurnupMode === 'testnet' || explicitTurnupMode === 'devnet');
  const key =
    explicit ??
    process.env.TURNUP_CKB_PRIVATE_KEY ??
    process.env.TURNUP_DEPLOYER_PRIVATE_KEY ??
    (allowGeneric
      ? process.env.CKB_TESTNET_PRIVATE_KEY ?? process.env.CKB_PRIVATE_KEY
      : undefined);
  if (!key) return undefined;
  const trimmed = key.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error('CKB private key must be a 0x-prefixed 32-byte hex string');
  }
  return trimmed.toLowerCase() as Hex;
}

export function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function sanitizeRpcUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === 'null' ? '[redacted-rpc-url]' : parsed.origin;
  } catch {
    return '[redacted-rpc-url]';
  }
}

/** Locate the compiled turnup-registry RISC-V ELF binary if present. */
export function resolveRegistryBinaryPath(): string | null {
  const rel = 'contracts/turnup-registry/target/riscv64imac-unknown-none-elf/release/turnup-registry';
  const candidates = [
    resolve(moduleDir(), '../..', rel),
    resolve(moduleDir(), '..', rel),
    resolve(process.cwd(), rel),
    resolve(process.cwd(), 'packages/ckb', rel),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** Compute the data2 code hash that would be produced by deploying the local ELF. */
export function computeLocalRegistryCodeHash(): Hex | null {
  const binaryPath = resolveRegistryBinaryPath();
  if (!binaryPath) return null;
  try {
    return ccc.hexFrom(ccc.hashCkb(new Uint8Array(readFileSync(binaryPath))));
  } catch {
    return null;
  }
}

function resolveDeploymentConfigPath(explicitPath?: string): string | null {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const candidates = [
    resolve(moduleDir(), '../../deployment.testnet.json'),
    resolve(moduleDir(), '../deployment.testnet.json'),
    resolve(process.cwd(), 'deployment.testnet.json'),
    resolve(process.cwd(), 'packages/ckb/deployment.testnet.json'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function loadDeploymentConfig(explicitPath?: string): CkbDeploymentConfig | null {
  const path = resolveDeploymentConfigPath(explicitPath);
  if (!path) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<CkbDeploymentConfig>;
    if (
      typeof raw.codeHash !== 'string' ||
      !/^0x[0-9a-fA-F]{64}$/.test(raw.codeHash) ||
      !raw.depOutPoint ||
      typeof raw.depOutPoint.txHash !== 'string' ||
      raw.depOutPoint.index === undefined
    ) {
      return null;
    }
    return {
      ...raw,
      codeHash: raw.codeHash.toLowerCase() as Hex,
      hashType: raw.hashType ?? 'data2',
      depOutPoint: {
        txHash: raw.depOutPoint.txHash.toLowerCase() as Hex,
        index: Number(raw.depOutPoint.index),
      },
    } as CkbDeploymentConfig;
  } catch {
    return null;
  }
}

export function explorerTxUrl(txHash: Hex): string {
  return `${EXPLORER_TX_BASE_URL}${txHash}`;
}

function buildTxReceipt(
  txHash: Hex,
  mode: 'testnet' | 'devnet' | 'offline',
  cellDataHex: Hex,
  blockNumber?: string,
): CkbTxReceipt {
  return {
    txHash,
    explorerUrl: explorerTxUrl(txHash),
    mode,
    cellDataHex,
    ...(blockNumber ? { blockNumber } : {}),
  };
}

// ============================================================================
// OfflineCkbClient: deterministic SHA-256 tx hashes + real binary cell bytes
// ============================================================================

export class OfflineCkbClient implements CkbClient {
  readonly mode = 'offline' as const;
  readonly contractCodeHash: Hex;

  private readonly eventsByEventId = new Map<string, Uint8Array>();
  private readonly eventsByTxHash = new Map<string, Uint8Array>();
  private readonly reputationsByAttendee = new Map<string, Uint8Array>();

  constructor() {
    this.contractCodeHash = sha256Hex('turnup-registry:offline:v1');
  }

  getExplorerTxUrl(txHash: Hex): string {
    return explorerTxUrl(txHash);
  }

  private stateMaps(): Array<[string, Map<string, Uint8Array>, boolean]> {
    return [
      ['eventsByEventId', this.eventsByEventId, false],
      ['eventsByTxHash', this.eventsByTxHash, true],
      ['reputationsByAttendee', this.reputationsByAttendee, true],
    ];
  }

  exportState(): string {
    const out: Record<string, unknown> = { version: 1 };
    for (const [name, map] of this.stateMaps()) {
      out[name] = Object.fromEntries(Array.from(map, ([k, v]) => [k, bytesToHex(v)]));
    }
    return JSON.stringify(out);
  }

  importState(serialized: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(serialized);
    } catch (error) {
      throw new Error(
        `OfflineCkbClient.importState: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('OfflineCkbClient.importState: expected a JSON object');
    }
    const state = parsed as Record<string, unknown>;
    const hydrated = this.stateMaps().map(([name, target, lowerCaseKeys]) => {
      const raw = state[name];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error(`OfflineCkbClient.importState: "${name}" must be an object map`);
      }
      const entries: Array<[string, Uint8Array]> = Object.entries(raw as Record<string, unknown>).map(
        ([mapKey, mapValue]) => [
          lowerCaseKeys ? mapKey.toLowerCase() : mapKey,
          hexToBytes(mapValue as string),
        ],
      );
      return [target, entries] as const;
    });
    for (const [target, entries] of hydrated) {
      target.clear();
      for (const [k, v] of entries) target.set(k, v);
    }
  }

  async anchorEvent(params: CkbAnchorEventParams): Promise<CkbTxReceipt> {
    const data = buildEventCreationCellData(params);
    validateEventCreation(data);
    const bytes = encodeEventCellData(data);
    const cellDataHex = bytesToHex(bytes);
    const txHash = sha256Hex(`turnup:offline:event-anchor:${params.eventId}:${cellDataHex}`);
    this.eventsByEventId.set(params.eventId, bytes);
    this.eventsByTxHash.set(txHash.toLowerCase(), bytes);
    return buildTxReceipt(txHash, 'offline', cellDataHex);
  }

  async finalizeEventProof(params: CkbFinalizeEventParams): Promise<CkbTxReceipt> {
    const previousBytes =
      (params.previousTxHash
        ? this.eventsByTxHash.get(params.previousTxHash.toLowerCase())
        : undefined) ?? this.eventsByEventId.get(params.eventId);
    if (!previousBytes) {
      throw new Error(`OfflineCkbClient: no anchored event cell found for event ${params.eventId}`);
    }
    const previous = decodeEventCellData(previousBytes);
    const next = buildFinalizedEventCellData(previous, {
      attendanceMerkleRoot: params.attendanceMerkleRoot,
      checkedInCount: params.checkedInCount,
      noShowCount: params.noShowCount,
    });
    const bytes = encodeEventCellData(next);
    const cellDataHex = bytesToHex(bytes);
    const txHash = sha256Hex(
      `turnup:offline:event-finalize:${params.eventId}:${params.previousTxHash ?? ZERO_HASH}:${params.totalDistributedShannons}:${cellDataHex}`,
    );
    this.eventsByEventId.set(params.eventId, bytes);
    this.eventsByTxHash.set(txHash.toLowerCase(), bytes);
    return buildTxReceipt(txHash, 'offline', cellDataHex);
  }

  async updateReputation(params: CkbUpdateReputationParams): Promise<CkbTxReceipt> {
    const next = buildReputationCellData({
      attendeePubkey: params.attendeePubkey,
      attendedCount: params.attendedCount,
      noShowCount: params.noShowCount,
      reliabilityScore: params.reliabilityScore,
      lastEventId: params.lastEventId,
    });
    const key = params.attendeePubkey.toLowerCase();
    const previousBytes = this.reputationsByAttendee.get(key);
    if (previousBytes) {
      validateReputationUpdate(decodeReputationCellData(previousBytes), next);
    } else {
      validateReputationCreation(next);
    }
    const bytes = encodeReputationCellData(next);
    const cellDataHex = bytesToHex(bytes);
    const txHash = sha256Hex(
      `turnup:offline:reputation:${key}:${cellDataHex}:${previousBytes ? 'update' : 'create'}`,
    );
    this.reputationsByAttendee.set(key, bytes);
    return buildTxReceipt(txHash, 'offline', cellDataHex);
  }

  async getStatus(): Promise<{
    mode: 'offline';
    rpcUrl: string;
    tipBlockNumber: string | null;
    contractDeployed: boolean;
    contractCodeHash: Hex;
    deployerAddress: string | null;
  }> {
    return {
      mode: 'offline',
      rpcUrl: 'offline://in-memory',
      tipBlockNumber: null,
      contractDeployed: false,
      contractCodeHash: this.contractCodeHash,
      deployerAddress: null,
    };
  }
}

// ============================================================================
// LiveCkbClient: CKB Testnet anchoring via @ckb-ccc/core
// ============================================================================

export class LiveCkbClient implements CkbClient {
  readonly mode: LiveCkbMode;
  readonly contractCodeHash: Hex;

  private readonly rpcUrl: string;
  private readonly deploymentConfig: CkbDeploymentConfig | null;
  private readonly privateKey?: Hex;
  private readonly waitForConfirmationMs: number;
  private readonly confirmImmediately: boolean;
  private readonly clientOwner: ccc.Owner<ccc.ClientPublicTestnet>;
  private readonly client: ccc.ClientPublicTestnet;
  private signer?: ccc.SignerCkbPrivateKey;
  private txChain: Promise<unknown> = Promise.resolve();
  private lastBroadcastTxHash: Hex | null = null;

  private readonly eventDataByEventId = new Map<string, { bytes: Uint8Array; txHash: Hex }>();
  private readonly eventDataByTxHash = new Map<string, Uint8Array>();
  private readonly reputationDataByAttendee = new Map<string, Uint8Array>();
  private readonly reputationOutpointByAttendee = new Map<
    string,
    { txHash: Hex; index: number }
  >();

  constructor(options: LiveCkbClientOptions = {}) {
    this.mode = options.mode ?? 'testnet';
    this.privateKey = resolvePrivateKey(options.privateKey);
    this.rpcUrl = options.rpcUrl ?? process.env.TURNUP_CKB_RPC_URL ?? DEFAULT_TESTNET_RPC_URL;
    this.waitForConfirmationMs = options.waitForConfirmationMs ?? 60_000;
    this.confirmImmediately =
      options.confirmImmediately ??
      (process.env.TURNUP_CKB_CONFIRM_IMMEDIATELY !== '0');
    this.deploymentConfig =
      options.deploymentConfig !== undefined
        ? options.deploymentConfig
        : loadDeploymentConfig(options.deploymentConfigPath);

    // Devnet must talk ONLY to its explicit RPC URL: never fall back to public testnet.
    const useTestnetFallback =
      this.mode === 'testnet' && this.rpcUrl === DEFAULT_TESTNET_RPC_URL;
    const urls: [string, ...string[]] = useTestnetFallback
      ? [this.rpcUrl, TESTNET_FALLBACK_RPC_URL]
      : [this.rpcUrl];
    this.clientOwner = ccc.ClientPublicTestnet.open({ urls });
    this.client = this.clientOwner.value;

    this.contractCodeHash =
      this.deploymentConfig?.codeHash ??
      computeLocalRegistryCodeHash() ??
      sha256Hex('turnup-registry:undeployed');
  }

  /** Release underlying RPC transport resources. */
  async dispose(): Promise<void> {
    await this.clientOwner.dispose();
  }

  getExplorerTxUrl(txHash: Hex): string {
    return explorerTxUrl(txHash);
  }

  private ensureSigner(): ccc.SignerCkbPrivateKey {
    if (!this.privateKey) {
      throw new Error(
        'LiveCkbClient requires a CKB private key. Pass privateKey or set TURNUP_CKB_PRIVATE_KEY.',
      );
    }
    if (!this.signer) {
      this.signer = new ccc.SignerCkbPrivateKey(this.client, this.privateKey);
    }
    return this.signer;
  }

  private registryTypeScript(argsHex: Hex = '0x'): ccc.Script | undefined {
    const config = this.deploymentConfig;
    if (!config) return undefined;
    return new ccc.Script(config.codeHash, config.hashType ?? 'data2', argsHex);
  }

  /** 32-byte blake2b lock hash of the signer's cell lock script. */
  private async getIssuerLockHash(): Promise<Hex> {
    const signer = this.ensureSigner();
    const { script: lock } = await signer.getRecommendedAddressObj();
    return ccc.hexFrom(lock.hash()).toLowerCase() as Hex;
  }

  /** Serialize all deployer wallet transactions to prevent UTXO double-spend races. */
  private enqueueTx<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.txChain.then(fn, fn);
    this.txChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private submitCellTransaction(params: {
    cellDataHex: Hex;
    typeArgsHex?: Hex;
    previousOutPoint?: { txHash: Hex; index: number } | null;
  }): Promise<{ txHash: Hex; blockNumber?: string }> {
    return this.enqueueTx(() => this.submitCellTransactionSerial(params));
  }

  private async awaitPendingBroadcast(): Promise<void> {
    if (!this.lastBroadcastTxHash || this.waitForConfirmationMs <= 0) return;
    const pending = this.lastBroadcastTxHash;
    this.lastBroadcastTxHash = null;
    try {
      await this.client.waitTransaction(pending, 0, this.waitForConfirmationMs, 2000);
    } catch {
      // Best-effort wait; CKB mempool/indexer will surface any real UTXO conflict.
    }
  }

  private async submitCellTransactionSerial(params: {
    cellDataHex: Hex;
    typeArgsHex?: Hex;
    previousOutPoint?: { txHash: Hex; index: number } | null;
  }): Promise<{ txHash: Hex; blockNumber?: string }> {
    await this.awaitPendingBroadcast();
    const signer = this.ensureSigner();
    const { script: lock } = await signer.getRecommendedAddressObj();
    const typeScript = this.registryTypeScript(params.typeArgsHex ?? '0x');

    const tx = ccc.Transaction.from({
      outputs: [{ lock, ...(typeScript ? { type: typeScript } : {}) }],
      outputsData: [params.cellDataHex],
    });

    if (params.previousOutPoint) {
      tx.addInput({ previousOutput: params.previousOutPoint });
    }

    if (typeScript && this.deploymentConfig) {
      tx.addCellDeps({
        outPoint: {
          txHash: this.deploymentConfig.depOutPoint.txHash,
          index: Number(this.deploymentConfig.depOutPoint.index),
        },
        depType: 'code',
      });
    }

    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer);

    const sentHash = await signer.sendTransaction(tx);
    const txHash = ccc.hexFrom(sentHash).toLowerCase() as Hex;

    let blockNumber: string | undefined;
    if (this.waitForConfirmationMs > 0) {
      if (this.confirmImmediately) {
        try {
          const confirmed = await this.client.waitTransaction(
            txHash,
            0,
            this.waitForConfirmationMs,
            2000,
          );
          if (confirmed?.blockNumber !== undefined) {
            blockNumber = ccc.numToHex(confirmed.blockNumber);
          }
        } catch {
          // Transaction was broadcast; block number is optional on the receipt.
        }
      } else {
        this.lastBroadcastTxHash = txHash;
      }
    }

    return { txHash, blockNumber };
  }

  async anchorEvent(params: CkbAnchorEventParams): Promise<CkbTxReceipt> {
    const data = buildEventCreationCellData(params);
    validateEventCreation(data);
    const bytes = encodeEventCellData(data);
    const cellDataHex = bytesToHex(bytes);
    const issuerLockHash = await this.getIssuerLockHash();

    const { txHash, blockNumber } = await this.submitCellTransaction({
      cellDataHex,
      typeArgsHex: buildEventTypeArgs(data.eventIdHash, issuerLockHash),
    });

    this.eventDataByEventId.set(params.eventId, { bytes, txHash });
    this.eventDataByTxHash.set(txHash.toLowerCase(), bytes);
    return buildTxReceipt(txHash, this.mode, cellDataHex, blockNumber);
  }

  private async resolvePreviousEventBytes(params: CkbFinalizeEventParams): Promise<{
    bytes: Uint8Array;
    outPoint: { txHash: Hex; index: number } | null;
  } | null> {
    if (params.previousTxHash) {
      const cached = this.eventDataByTxHash.get(params.previousTxHash.toLowerCase());
      if (cached) {
        return { bytes: cached, outPoint: { txHash: params.previousTxHash, index: 0 } };
      }
      try {
        const cell = await this.client.getCellLive(
          { txHash: params.previousTxHash, index: 0 },
          true,
          true,
        );
        if (cell?.outputData) {
          return {
            bytes: hexToBytes(cell.outputData),
            outPoint: { txHash: params.previousTxHash, index: 0 },
          };
        }
      } catch {
        // Fall through to local eventId cache / live type-script lookup below.
      }
    }

    const byEvent = this.eventDataByEventId.get(params.eventId);
    if (byEvent) {
      return { bytes: byEvent.bytes, outPoint: { txHash: byEvent.txHash, index: 0 } };
    }
    return null;
  }

  async finalizeEventProof(params: CkbFinalizeEventParams): Promise<CkbTxReceipt> {
    let resolved = await this.resolvePreviousEventBytes(params);
    let issuerLockHash: Hex | undefined;

    if (!resolved && this.deploymentConfig) {
      issuerLockHash = await this.getIssuerLockHash();
      const typeScript = this.registryTypeScript(
        buildEventTypeArgs(sha256Hex(params.eventId), issuerLockHash),
      );
      if (typeScript) {
        for await (const cell of this.client.findCellsByType(typeScript, true, 'desc', 1)) {
          if (!cell.outPoint || !cell.outputData) continue;
          const liveBytes = hexToBytes(cell.outputData);
          const liveEvent = decodeEventCellData(liveBytes);
          const liveTxHash = ccc.hexFrom(cell.outPoint.txHash).toLowerCase() as Hex;
          if (
            liveEvent.status === STATUS_SETTLED &&
            liveEvent.attendanceMerkleRoot === params.attendanceMerkleRoot.toLowerCase()
          ) {
            this.eventDataByEventId.set(params.eventId, { bytes: liveBytes, txHash: liveTxHash });
            this.eventDataByTxHash.set(liveTxHash, liveBytes);
            return buildTxReceipt(liveTxHash, this.mode, bytesToHex(liveBytes));
          }
          resolved = {
            bytes: liveBytes,
            outPoint: { txHash: liveTxHash, index: Number(cell.outPoint.index) },
          };
          break;
        }
      }
    }

    if (!resolved) {
      throw new Error(
        params.previousTxHash
          ? `LiveCkbClient: previous event cell ${params.previousTxHash} not found live on-chain`
          : `LiveCkbClient: cannot finalize event ${params.eventId} without previousTxHash or a locally anchored event cell`,
      );
    }

    const previous = decodeEventCellData(resolved.bytes);
    if (
      previous.status === STATUS_SETTLED &&
      previous.attendanceMerkleRoot === params.attendanceMerkleRoot.toLowerCase() &&
      resolved.outPoint
    ) {
      return buildTxReceipt(resolved.outPoint.txHash, this.mode, bytesToHex(resolved.bytes));
    }

    const next = buildFinalizedEventCellData(previous, {
      attendanceMerkleRoot: params.attendanceMerkleRoot,
      checkedInCount: params.checkedInCount,
      noShowCount: params.noShowCount,
    });
    const bytes = encodeEventCellData(next);
    const cellDataHex = bytesToHex(bytes);

    if (!resolved.outPoint && this.deploymentConfig) {
      throw new Error(
        'LiveCkbClient: deployed registry contract requires previous event cell input for finalization',
      );
    }

    issuerLockHash ??= await this.getIssuerLockHash();
    const { txHash, blockNumber } = await this.submitCellTransaction({
      cellDataHex,
      typeArgsHex: buildEventTypeArgs(next.eventIdHash, issuerLockHash),
      previousOutPoint: resolved.outPoint,
    });

    if (resolved.outPoint) {
      this.eventDataByTxHash.delete(resolved.outPoint.txHash.toLowerCase());
    }
    this.eventDataByEventId.set(params.eventId, { bytes, txHash });
    this.eventDataByTxHash.set(txHash.toLowerCase(), bytes);
    return buildTxReceipt(txHash, this.mode, cellDataHex, blockNumber);
  }

  async updateReputation(params: CkbUpdateReputationParams): Promise<CkbTxReceipt> {
    return this.enqueueTx(async () => {
      await this.awaitPendingBroadcast();
      const next = buildReputationCellData({
        attendeePubkey: params.attendeePubkey,
        attendedCount: params.attendedCount,
        noShowCount: params.noShowCount,
        reliabilityScore: params.reliabilityScore,
        lastEventId: params.lastEventId,
      });
      const key = params.attendeePubkey.toLowerCase();
      const issuerLockHash = await this.getIssuerLockHash();
      const typeArgsHex = buildReputationTypeArgs(next.attendeePubkeyHash, issuerLockHash);
      const typeScript = this.deploymentConfig ? this.registryTypeScript(typeArgsHex) : undefined;

      let previousBytes: Uint8Array | null = this.reputationDataByAttendee.get(key) ?? null;
      let previousOutPoint: { txHash: Hex; index: number } | null =
        this.reputationOutpointByAttendee.get(key) ?? null;

      // C11: never fork a new Reputation Cell when the outpoint is not in memory.
      if (!previousOutPoint) {
        let lookupError: unknown = null;
        if (params.previousTxHash) {
          const previousTxHash = params.previousTxHash.toLowerCase() as Hex;
          try {
            const cell = await this.client.getCellLive(
              { txHash: previousTxHash, index: 0 },
              true,
              true,
            );
            if (cell?.outputData) {
              const fetched = hexToBytes(cell.outputData);
              decodeReputationCellData(fetched);
              previousBytes = fetched;
              previousOutPoint = { txHash: previousTxHash, index: 0 };
            } else {
              lookupError = new Error(`cell ${previousTxHash} not live`);
            }
          } catch (error) {
            lookupError = error;
          }
        }

        if (!previousOutPoint && this.deploymentConfig && typeScript) {
          try {
            for await (const cell of this.client.findCellsByType(typeScript, true, 'desc', 1)) {
              if (cell.outPoint && cell.outputData) {
                const fetched = hexToBytes(cell.outputData);
                decodeReputationCellData(fetched);
                previousBytes = fetched;
                previousOutPoint = {
                  txHash: ccc.hexFrom(cell.outPoint.txHash).toLowerCase() as Hex,
                  index: Number(cell.outPoint.index),
                };
                break;
              }
            }
          } catch (error) {
            if (params.previousTxHash) {
              throw lookupError ?? error;
            }
            throw error;
          }
        }

        if (!previousOutPoint && params.previousTxHash) {
          throw new Error(
            `LiveCkbClient: previous reputation cell ${params.previousTxHash} not found live on-chain${lookupError instanceof Error ? `: ${lookupError.message}` : ''}`,
          );
        }
      }

      if (previousBytes) {
        validateReputationUpdate(decodeReputationCellData(previousBytes), next);
      } else {
        validateReputationCreation(next);
      }
      const bytes = encodeReputationCellData(next);
      const cellDataHex = bytesToHex(bytes);

      const { txHash, blockNumber } = await this.submitCellTransactionSerial({
        cellDataHex,
        typeArgsHex,
        previousOutPoint,
      });

      this.reputationDataByAttendee.set(key, bytes);
      this.reputationOutpointByAttendee.set(key, { txHash, index: 0 });
      return buildTxReceipt(txHash, this.mode, cellDataHex, blockNumber);
    });
  }

  async readReputation(attendeePubkey: Hex): Promise<{
    attendedCount: number;
    noShowCount: number;
    reliabilityScore: number;
    txHash: Hex;
  } | null> {
    if (!this.deploymentConfig || !this.privateKey) return null;
    try {
      const probe = buildReputationCellData({
        attendeePubkey,
        attendedCount: 0,
        noShowCount: 0,
        reliabilityScore: 100,
        lastEventId: 'lookup',
      });
      const issuerLockHash = await this.getIssuerLockHash();
      const typeScript = this.registryTypeScript(
        buildReputationTypeArgs(probe.attendeePubkeyHash, issuerLockHash),
      );
      if (!typeScript) return null;
      for await (const cell of this.client.findCellsByType(typeScript, true, 'desc', 1)) {
        if (cell.outPoint && cell.outputData) {
          const decoded = decodeReputationCellData(hexToBytes(cell.outputData));
          return {
            attendedCount: decoded.attendedCount,
            noShowCount: decoded.noShowCount,
            reliabilityScore: Math.round(decoded.reliabilityScoreBps / 100),
            txHash: ccc.hexFrom(cell.outPoint.txHash).toLowerCase() as Hex,
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async getStatus(): Promise<{
    mode: LiveCkbMode;
    rpcUrl: string;
    tipBlockNumber: string | null;
    contractDeployed: boolean;
    contractCodeHash: Hex;
    deployerAddress: string | null;
  }> {
    const tip = await this.client.getTip();
    const tipBlockNumber = tip !== undefined && tip !== null ? ccc.numToHex(tip) : null;

    let contractDeployed = false;
    if (this.deploymentConfig) {
      try {
        const depCell = await this.client.getCell({
          txHash: this.deploymentConfig.depOutPoint.txHash,
          index: Number(this.deploymentConfig.depOutPoint.index),
        });
        contractDeployed = Boolean(depCell);
      } catch {
        // If lookup fails transiently, trust the configured deployment.
        contractDeployed = true;
      }
    }

    let deployerAddress = this.deploymentConfig?.deployerAddress ?? null;
    if (!deployerAddress && this.privateKey) {
      try {
        deployerAddress = await this.ensureSigner().getRecommendedAddress();
      } catch {
        deployerAddress = null;
      }
    }

    return {
      mode: this.mode,
      rpcUrl: sanitizeRpcUrl(this.rpcUrl),
      tipBlockNumber,
      contractDeployed,
      contractCodeHash: this.contractCodeHash,
      deployerAddress,
    };
  }
}

// ============================================================================
// Factory
// ============================================================================

export function createCkbClient(options: CreateCkbClientOptions = {}): CkbClient {
  const envMode = (process.env.TURNUP_CKB_MODE ?? process.env.CKB_MODE)?.toLowerCase();
  const key = resolvePrivateKey(options.privateKey);
  const mode: 'testnet' | 'devnet' | 'offline' =
    options.mode ??
    (envMode === 'offline'
      ? 'offline'
      : envMode === 'devnet'
        ? 'devnet'
        : envMode === 'testnet' || envMode === 'live'
          ? 'testnet'
          : key
            ? 'testnet'
            : 'offline');

  if (mode === 'offline') {
    return new OfflineCkbClient();
  }
  return new LiveCkbClient({ ...options, mode: mode === 'devnet' ? 'devnet' : 'testnet' });
}
