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
  KIND_EVENT,
  KIND_REPUTATION,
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
  validateCellData,
  validateEventCreation,
  validateEventFinalization,
  validateReputationCreation,
  validateReputationUpdate,
} from './codec.js';
import type { EventCellData, ReputationCellData } from './codec.js';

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
}

export interface CreateCkbClientOptions extends Omit<LiveCkbClientOptions, 'mode'> {
  mode?: 'testnet' | 'devnet' | 'offline';
}

function envPrivateKey(): Hex | undefined {
  const key =
    process.env.TURNUP_CKB_PRIVATE_KEY ??
    process.env.CKB_TESTNET_PRIVATE_KEY ??
    process.env.CKB_PRIVATE_KEY ??
    process.env.TURNUP_DEPLOYER_PRIVATE_KEY;
  if (!key) return undefined;
  const trimmed = key.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error('CKB private key env var must be a 0x-prefixed 32-byte hex string');
  }
  return trimmed.toLowerCase() as Hex;
}

function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** Locate the compiled turnup-registry RISC-V ELF binary if present. */
export function resolveRegistryBinaryPath(): string | null {
  const candidates = [
    resolve(moduleDir(), '../../contracts/turnup-registry/target/riscv64imac-unknown-none-elf/release/turnup-registry'),
    resolve(moduleDir(), '../contracts/turnup-registry/target/riscv64imac-unknown-none-elf/release/turnup-registry'),
    resolve(process.cwd(), 'contracts/turnup-registry/target/riscv64imac-unknown-none-elf/release/turnup-registry'),
    resolve(process.cwd(), 'packages/ckb/contracts/turnup-registry/target/riscv64imac-unknown-none-elf/release/turnup-registry'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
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
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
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

export interface InspectedCkbCell {
  txHash: Hex;
  explorerUrl: string;
  mode: 'testnet' | 'devnet' | 'offline';
  cellDataHex: Hex;
  kind: 'event' | 'reputation';
  event?: EventCellData;
  reputation?: ReputationCellData;
}

/** Decode a `TNUP` cell's data hex into its typed representation for inspection. */
export function decodeInspectableCellData(
  cellDataHex: Hex,
): Pick<InspectedCkbCell, 'kind' | 'event' | 'reputation'> {
  const kindByte = validateCellData(cellDataHex);
  if (kindByte === KIND_EVENT) {
    return { kind: 'event', event: decodeEventCellData(cellDataHex) };
  }
  if (kindByte === KIND_REPUTATION) {
    return { kind: 'reputation', reputation: decodeReputationCellData(cellDataHex) };
  }
  throw new Error(`Unknown TNUP cell kind: ${String(kindByte)}`);
}

function buildInspectedCell(
  txHash: Hex,
  mode: 'testnet' | 'devnet' | 'offline',
  cellDataHex: Hex,
): InspectedCkbCell {
  return {
    txHash: txHash.toLowerCase() as Hex,
    explorerUrl: explorerTxUrl(txHash),
    mode,
    cellDataHex,
    ...decodeInspectableCellData(cellDataHex),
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
  private readonly reputationsByTxHash = new Map<string, Uint8Array>();

  constructor() {
    this.contractCodeHash = sha256Hex('turnup-registry:offline:v1');
  }

  getExplorerTxUrl(txHash: Hex): string {
    return explorerTxUrl(txHash);
  }

  exportState(): string {
    const serializeMap = (map: Map<string, Uint8Array>): Record<string, Hex> => {
      const out: Record<string, Hex> = {};
      for (const [key, value] of map) {
        out[key] = bytesToHex(value);
      }
      return out;
    };
    return JSON.stringify({
      version: 1,
      eventsByEventId: serializeMap(this.eventsByEventId),
      eventsByTxHash: serializeMap(this.eventsByTxHash),
      reputationsByAttendee: serializeMap(this.reputationsByAttendee),
      reputationsByTxHash: serializeMap(this.reputationsByTxHash),
    });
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
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('OfflineCkbClient.importState: expected a JSON object');
    }
    const state = parsed as Record<string, unknown>;
    const readMap = (
      key: string,
      lowerCaseKeys: boolean,
      required: boolean,
    ): Map<string, Uint8Array> => {
      const raw = state[key];
      if (raw === undefined && !required) return new Map();
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error(`OfflineCkbClient.importState: "${key}" must be an object map`);
      }
      const map = new Map<string, Uint8Array>();
      for (const [mapKey, mapValue] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof mapValue !== 'string' || !/^0x[0-9a-fA-F]*$/.test(mapValue)) {
          throw new Error(
            `OfflineCkbClient.importState: "${key}" entry "${mapKey}" must be a hex string`,
          );
        }
        const normalizedKey = lowerCaseKeys ? mapKey.toLowerCase() : mapKey;
        map.set(normalizedKey, hexToBytes(mapValue));
      }
      return map;
    };

    const importedEventsByEventId = readMap('eventsByEventId', false, true);
    const importedEventsByTxHash = readMap('eventsByTxHash', true, true);
    const importedReputationsByAttendee = readMap('reputationsByAttendee', true, true);
    const importedReputationsByTxHash = readMap('reputationsByTxHash', true, false);

    this.eventsByEventId.clear();
    this.eventsByTxHash.clear();
    this.reputationsByAttendee.clear();
    this.reputationsByTxHash.clear();
    for (const [key, value] of importedEventsByEventId) this.eventsByEventId.set(key, value);
    for (const [key, value] of importedEventsByTxHash) this.eventsByTxHash.set(key, value);
    for (const [key, value] of importedReputationsByAttendee) {
      this.reputationsByAttendee.set(key, value);
    }
    for (const [key, value] of importedReputationsByTxHash) {
      this.reputationsByTxHash.set(key, value);
    }
  }

  private receipt(txHash: Hex, cellDataHex: Hex): CkbTxReceipt {
    return {
      txHash,
      explorerUrl: this.getExplorerTxUrl(txHash),
      mode: 'offline',
      cellDataHex,
    };
  }

  async anchorEvent(params: CkbAnchorEventParams): Promise<CkbTxReceipt> {
    const data = buildEventCreationCellData(params);
    validateEventCreation(data);
    const bytes = encodeEventCellData(data);
    const cellDataHex = bytesToHex(bytes);
    const txHash = sha256Hex(
      `turnup:offline:event-anchor:${params.eventId}:${cellDataHex}`,
    );
    const key = params.eventId;
    this.eventsByEventId.set(key, bytes);
    this.eventsByTxHash.set(txHash.toLowerCase(), bytes);
    return this.receipt(txHash, cellDataHex);
  }

  async finalizeEventProof(params: CkbFinalizeEventParams): Promise<CkbTxReceipt> {
    const previousBytes =
      (params.previousTxHash
        ? this.eventsByTxHash.get(params.previousTxHash.toLowerCase())
        : undefined) ?? this.eventsByEventId.get(params.eventId);
    if (!previousBytes) {
      throw new Error(
        `OfflineCkbClient: no anchored event cell found for event ${params.eventId}`,
      );
    }
    const previous = decodeEventCellData(previousBytes);
    const next = buildFinalizedEventCellData(previous, {
      attendanceMerkleRoot: params.attendanceMerkleRoot,
      checkedInCount: params.checkedInCount,
      noShowCount: params.noShowCount,
    });
    validateEventFinalization(previous, next);
    const bytes = encodeEventCellData(next);
    const cellDataHex = bytesToHex(bytes);
    const txHash = sha256Hex(
      `turnup:offline:event-finalize:${params.eventId}:${params.previousTxHash ?? ZERO_HASH}:${params.totalDistributedShannons}:${cellDataHex}`,
    );
    this.eventsByEventId.set(params.eventId, bytes);
    this.eventsByTxHash.set(txHash.toLowerCase(), bytes);
    return this.receipt(txHash, cellDataHex);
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
      const previous = decodeReputationCellData(previousBytes);
      validateReputationUpdate(previous, next);
    } else {
      validateReputationCreation(next);
    }
    const bytes = encodeReputationCellData(next);
    const cellDataHex = bytesToHex(bytes);
    const txHash = sha256Hex(
      `turnup:offline:reputation:${key}:${cellDataHex}:${previousBytes ? 'update' : 'create'}`,
    );
    this.reputationsByAttendee.set(key, bytes);
    this.reputationsByTxHash.set(txHash.toLowerCase(), bytes);
    return this.receipt(txHash, cellDataHex);
  }

  inspectCell(txHash: Hex): InspectedCkbCell {
    const normalized = txHash.toLowerCase();
    const bytes = this.eventsByTxHash.get(normalized) ?? this.reputationsByTxHash.get(normalized);
    if (!bytes) {
      throw new Error(`OfflineCkbClient: no anchored cell found for tx ${txHash}`);
    }
    return buildInspectedCell(txHash, 'offline', bytesToHex(bytes));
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
  private readonly clientOwner: ccc.Owner<ccc.ClientPublicTestnet>;
  private readonly client: ccc.ClientPublicTestnet;
  private signer?: ccc.SignerCkbPrivateKey;
  private txChain: Promise<unknown> = Promise.resolve();

  private readonly eventDataByEventId = new Map<string, { bytes: Uint8Array; txHash: Hex }>();
  private readonly eventDataByTxHash = new Map<string, Uint8Array>();
  private readonly reputationDataByAttendee = new Map<string, Uint8Array>();
  private readonly reputationOutpointByAttendee = new Map<
    string,
    { txHash: Hex; index: number }
  >();

  constructor(options: LiveCkbClientOptions = {}) {
    this.mode = options.mode ?? 'testnet';
    this.privateKey = options.privateKey ?? envPrivateKey();
    this.rpcUrl =
      options.rpcUrl ??
      process.env.TURNUP_CKB_RPC_URL ??
      DEFAULT_TESTNET_RPC_URL;
    this.waitForConfirmationMs = options.waitForConfirmationMs ?? 60_000;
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

  private async submitCellTransactionSerial(params: {
    cellDataHex: Hex;
    typeArgsHex?: Hex;
    previousOutPoint?: { txHash: Hex; index: number } | null;
  }): Promise<{ txHash: Hex; blockNumber?: string }> {
    const signer = this.ensureSigner();
    const { script: lock } = await signer.getRecommendedAddressObj();
    const typeScript = this.registryTypeScript(params.typeArgsHex ?? '0x');

    const tx = ccc.Transaction.from({
      outputs: [
        {
          lock,
          ...(typeScript ? { type: typeScript } : {}),
        },
      ],
      outputsData: [params.cellDataHex],
    });

    if (params.previousOutPoint) {
      tx.addInput({
        previousOutput: params.previousOutPoint,
      });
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

    return {
      txHash,
      explorerUrl: this.getExplorerTxUrl(txHash),
      mode: this.mode,
      cellDataHex,
      ...(blockNumber ? { blockNumber } : {}),
    };
  }

  private async resolvePreviousEventBytes(params: CkbFinalizeEventParams): Promise<{
    bytes: Uint8Array;
    outPoint: { txHash: Hex; index: number } | null;
  }> {
    if (params.previousTxHash) {
      const cached = this.eventDataByTxHash.get(params.previousTxHash.toLowerCase());
      if (cached) {
        return {
          bytes: cached,
          outPoint: { txHash: params.previousTxHash, index: 0 },
        };
      }
      try {
        const cell = await this.client.getCell({
          txHash: params.previousTxHash,
          index: 0,
        });
        if (cell?.outputData) {
          return {
            bytes: hexToBytes(cell.outputData),
            outPoint: { txHash: params.previousTxHash, index: 0 },
          };
        }
      } catch {
        // Fall through to local eventId cache below.
      }
      const byEvent = this.eventDataByEventId.get(params.eventId);
      if (byEvent) {
        return {
          bytes: byEvent.bytes,
          outPoint: { txHash: byEvent.txHash, index: 0 },
        };
      }
      throw new Error(
        `LiveCkbClient: previous event cell ${params.previousTxHash} not found on-chain`,
      );
    }

    const byEvent = this.eventDataByEventId.get(params.eventId);
    if (byEvent) {
      return {
        bytes: byEvent.bytes,
        outPoint: { txHash: byEvent.txHash, index: 0 },
      };
    }
    throw new Error(
      `LiveCkbClient: cannot finalize event ${params.eventId} without previousTxHash or a locally anchored event cell`,
    );
  }

  async finalizeEventProof(params: CkbFinalizeEventParams): Promise<CkbTxReceipt> {
    const { bytes: previousBytes, outPoint } = await this.resolvePreviousEventBytes(params);
    const previous = decodeEventCellData(previousBytes);
    const next = buildFinalizedEventCellData(previous, {
      attendanceMerkleRoot: params.attendanceMerkleRoot,
      checkedInCount: params.checkedInCount,
      noShowCount: params.noShowCount,
    });
    validateEventFinalization(previous, next);
    const bytes = encodeEventCellData(next);
    const cellDataHex = bytesToHex(bytes);

    if (!outPoint && this.deploymentConfig) {
      throw new Error(
        'LiveCkbClient: deployed registry contract requires previous event cell input for finalization',
      );
    }

    const issuerLockHash = await this.getIssuerLockHash();
    const { txHash, blockNumber } = await this.submitCellTransaction({
      cellDataHex,
      typeArgsHex: buildEventTypeArgs(next.eventIdHash, issuerLockHash),
      previousOutPoint: outPoint,
    });

    this.eventDataByEventId.set(params.eventId, { bytes, txHash });
    this.eventDataByTxHash.set(txHash.toLowerCase(), bytes);

    return {
      txHash,
      explorerUrl: this.getExplorerTxUrl(txHash),
      mode: this.mode,
      cellDataHex,
      ...(blockNumber ? { blockNumber } : {}),
    };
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
          const cell = await this.client.getCell({ txHash: previousTxHash, index: 0 });
          if (cell?.outputData) {
            const fetched = hexToBytes(cell.outputData);
            decodeReputationCellData(fetched);
            previousBytes = fetched;
            previousOutPoint = { txHash: previousTxHash, index: 0 };
          } else {
            lookupError = new Error(`cell ${previousTxHash} not found`);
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
          `LiveCkbClient: previous reputation cell ${params.previousTxHash} not found on-chain${lookupError instanceof Error ? `: ${lookupError.message}` : ''}`,
        );
      }
    }

    if (previousBytes) {
      const previous = decodeReputationCellData(previousBytes);
      validateReputationUpdate(previous, next);
    } else {
      validateReputationCreation(next);
    }
    const bytes = encodeReputationCellData(next);
    const cellDataHex = bytesToHex(bytes);

    const { txHash, blockNumber } = await this.submitCellTransaction({
      cellDataHex,
      typeArgsHex,
      previousOutPoint,
    });

    this.reputationDataByAttendee.set(key, bytes);
    this.reputationOutpointByAttendee.set(key, { txHash, index: 0 });

    return {
      txHash,
      explorerUrl: this.getExplorerTxUrl(txHash),
      mode: this.mode,
      cellDataHex,
      ...(blockNumber ? { blockNumber } : {}),
    };
  }

  async inspectCell(txHash: Hex): Promise<InspectedCkbCell> {
    const cell = await this.client.getCell({ txHash, index: 0 });
    if (!cell?.outputData) {
      throw new Error(`LiveCkbClient: cell ${txHash}:0 not found on-chain`);
    }
    return buildInspectedCell(txHash, this.mode, cell.outputData as Hex);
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
    let tipBlockNumber: string | null = null;
    if (tip !== undefined && tip !== null) {
      tipBlockNumber = ccc.numToHex(tip);
    }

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
      rpcUrl: this.rpcUrl,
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
  const key = options.privateKey ?? envPrivateKey();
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
