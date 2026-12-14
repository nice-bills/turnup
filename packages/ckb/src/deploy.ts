// ============================================================================
// Deploy the compiled turnup-registry RISC-V ELF onto CKB Testnet (data2)
// ============================================================================

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ccc } from '@ckb-ccc/core';
import type { Hex } from '@turnup/shared';
import {
  DEFAULT_TESTNET_RPC_URL,
  TESTNET_FALLBACK_RPC_URL,
  explorerTxUrl,
  resolveRegistryBinaryPath,
} from './client.js';
import type { CkbDeploymentConfig } from './client.js';

export interface DeployRegistryOptions {
  privateKey?: Hex;
  rpcUrl?: string;
  binaryPath?: string;
  outputPath?: string;
  waitForConfirmationMs?: number;
}

function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function findCkbPackageRoot(): string {
  let current = moduleDir();
  for (let i = 0; i < 6; i++) {
    const pkgPath = resolve(current, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === '@turnup/ckb') return current;
      } catch {
        // keep walking
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(moduleDir(), '../..');
}

function requirePrivateKey(explicit?: Hex): Hex {
  const key =
    explicit ??
    process.env.TURNUP_CKB_PRIVATE_KEY ??
    process.env.CKB_TESTNET_PRIVATE_KEY ??
    process.env.CKB_PRIVATE_KEY ??
    process.env.TURNUP_DEPLOYER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key.trim())) {
    throw new Error(
      'A 0x-prefixed 32-byte private key is required. Set TURNUP_CKB_PRIVATE_KEY or pass privateKey.',
    );
  }
  return key.trim().toLowerCase() as Hex;
}

export async function deployRegistryContract(
  options: DeployRegistryOptions = {},
): Promise<CkbDeploymentConfig> {
  const privateKey = requirePrivateKey(options.privateKey);
  const rpcUrl =
    options.rpcUrl ?? process.env.TURNUP_CKB_RPC_URL ?? DEFAULT_TESTNET_RPC_URL;
  const binaryPath =
    options.binaryPath ??
    resolveRegistryBinaryPath() ??
    resolve(
      findCkbPackageRoot(),
      'contracts/turnup-registry/target/riscv64imac-unknown-none-elf/release/turnup-registry',
    );

  if (!existsSync(binaryPath)) {
    throw new Error(
      `Compiled contract binary not found at ${binaryPath}. Run: cd contracts/turnup-registry && cargo build --release --target riscv64imac-unknown-none-elf`,
    );
  }

  const binary = readFileSync(binaryPath);
  const dataHex = `0x${binary.toString('hex')}` as Hex;
  // CKB data2 code hash is the CKB blake2b hash of the binary cell data.
  const codeHash = ccc.hexFrom(ccc.hashCkb(new Uint8Array(binary))).toLowerCase() as Hex;

  const urls: [string, ...string[]] =
    rpcUrl === DEFAULT_TESTNET_RPC_URL ? [rpcUrl, TESTNET_FALLBACK_RPC_URL] : [rpcUrl];
  const clientOwner = ccc.ClientPublicTestnet.open({ urls });
  const client = clientOwner.value;
  try {
    const signer = new ccc.SignerCkbPrivateKey(client, privateKey);
    const address = await signer.getRecommendedAddressObj();
    const deployerAddress = address.toString();

    // Place contract binary under an unspendable lock so future deployer txs
    // cannot accidentally consume the contract code cell as capacity.
    const immutableCodeLock = new ccc.Script(
      '0x0000000000000000000000000000000000000000000000000000000000000000',
      'data',
      '0x',
    );
    const tx = ccc.Transaction.from({
      outputs: [{ lock: immutableCodeLock }],
      outputsData: [dataHex],
    });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer);
    const txHash = ccc.hexFrom(await signer.sendTransaction(tx)).toLowerCase() as Hex;

    const waitMs = options.waitForConfirmationMs ?? 45_000;
    if (waitMs > 0) {
      try {
        await client.waitTransaction(txHash, 0, waitMs, 2000);
      } catch {
        // Deployment was broadcast; the outpoint will confirm shortly.
      }
    }

    const config: CkbDeploymentConfig = {
      network: 'testnet',
      codeHash,
      hashType: 'data2',
      depOutPoint: { txHash, index: 0 },
      deployerAddress,
      txHash,
      explorerUrl: explorerTxUrl(txHash),
      deployedAt: new Date().toISOString(),
      binarySize: binary.length,
    };

    const outputPath =
      options.outputPath ?? resolve(findCkbPackageRoot(), 'deployment.testnet.json');
    writeFileSync(outputPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    return config;
  } finally {
    await clientOwner.dispose();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  deployRegistryContract()
    .then((config) => {
      console.log(
        `Deployed turnup-registry data2 code hash: ${config.codeHash}\nTx: ${config.explorerUrl}`,
      );
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
