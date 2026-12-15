/**
 * Signer boundaries (ADR-42, ADR-44, CLAUDE.md §9). The admission signer only signs EIP-712 permits and
 * never sends transactions; the provisioner signer signs lifecycle transactions. They are always
 * different keys.
 * - `ephemeral`: keys generated in memory for local/test against the SimulatedChain.
 * - `local-key` (ADR-65): dedicated limited-fund hot keys read from ignored env for local Anvil or
 *   Robinhood testnet only. Rejected for staging/production by configuration validation. Keys are never
 *   logged (logger redaction) and must hold the matching on-chain roles.
 * - `kms` (ADR-80, P4-11): AWS KMS secp256k1 keys; the private key never leaves the KMS. Built only by
 *   `createSignersAsync` (it must read the public keys first); the admission key signs only OrderPermit
 *   typed data and the provisioner key only chain-bound EIP-1559 transactions. No fallback to local keys.
 */
import type { LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Env } from './env';
import { createAwsKmsClient, createKmsAccount, type KmsClientLike } from './kms-signer';

export interface Signers {
  admission: LocalAccount | null;
  provisioner: LocalAccount | null;
  mode: Env['SIGNER_MODE'];
}

export function createSigners(env: Pick<Env, 'SIGNER_MODE' | 'APP_ENV'> & Partial<Pick<Env, 'ADMISSION_SIGNER_PRIVATE_KEY' | 'PROVISIONER_PRIVATE_KEY' | 'CHAIN_ID'>>): Signers {
  if (env.SIGNER_MODE === 'disabled') return { admission: null, provisioner: null, mode: 'disabled' };
  if (env.SIGNER_MODE === 'kms') throw new Error('KMS signers need createSignersAsync (public keys are read from the KMS at startup)');
  if (env.SIGNER_MODE === 'local-key') {
    if (env.APP_ENV !== 'local' && env.APP_ENV !== 'test') throw new Error('local-key signers are only allowed in local/test');
    if (env.CHAIN_ID !== undefined && env.CHAIN_ID !== 31337 && env.CHAIN_ID !== 46630) throw new Error('local-key signers are only allowed on Anvil or testnet');
    if (!env.ADMISSION_SIGNER_PRIVATE_KEY || !env.PROVISIONER_PRIVATE_KEY) throw new Error('local-key signers require both signer key variables');
    const admission = privateKeyToAccount(env.ADMISSION_SIGNER_PRIVATE_KEY as `0x${string}`);
    const provisioner = privateKeyToAccount(env.PROVISIONER_PRIVATE_KEY as `0x${string}`);
    if (admission.address === provisioner.address) throw new Error('Signer keys must differ');
    return { admission, provisioner, mode: 'local-key' };
  }
  if (env.APP_ENV !== 'local' && env.APP_ENV !== 'test') throw new Error('Ephemeral signers are only allowed in local/test');
  const admission = privateKeyToAccount(generatePrivateKey());
  const provisioner = privateKeyToAccount(generatePrivateKey());
  if (admission.address === provisioner.address) throw new Error('Signer keys must differ');
  return { admission, provisioner, mode: 'ephemeral' };
}

type KmsEnv = Pick<Env, 'SIGNER_MODE' | 'APP_ENV' | 'CHAIN_ID'> &
  Partial<Pick<Env, 'ADMISSION_SIGNER_PRIVATE_KEY' | 'PROVISIONER_PRIVATE_KEY' | 'ADMISSION_SIGNER_KMS_KEY_ID' | 'PROVISIONER_KMS_KEY_ID' | 'KMS_REGION' | 'ADMISSION_SIGNER_ADDRESS' | 'PROVISIONER_ADDRESS'>>;

/**
 * Builds the signers for every mode. KMS mode connects to the KMS (or the injected client), verifies
 * both public keys against the pinned addresses and fails closed on any mismatch, timeout or overlap.
 */
export async function createSignersAsync(env: KmsEnv, deps: { kmsClient?: KmsClientLike; timeoutMs?: number } = {}): Promise<Signers> {
  if (env.SIGNER_MODE !== 'kms') return createSigners(env);
  const { ADMISSION_SIGNER_KMS_KEY_ID: aKey, PROVISIONER_KMS_KEY_ID: pKey, KMS_REGION: region, ADMISSION_SIGNER_ADDRESS: aAddr, PROVISIONER_ADDRESS: pAddr } = env;
  if (!aKey || !pKey || !aAddr || !pAddr || (!region && !deps.kmsClient)) {
    throw new Error('SIGNER_MODE=kms requires ADMISSION_SIGNER_KMS_KEY_ID, PROVISIONER_KMS_KEY_ID, KMS_REGION, ADMISSION_SIGNER_ADDRESS and PROVISIONER_ADDRESS');
  }
  if (aKey === pKey || aAddr.toLowerCase() === pAddr.toLowerCase()) throw new Error('Admission and provisioner KMS keys must be different keys');
  if (env.ADMISSION_SIGNER_PRIVATE_KEY || env.PROVISIONER_PRIVATE_KEY) throw new Error('Private key variables must not be set with SIGNER_MODE=kms');
  const client = deps.kmsClient ?? (await createAwsKmsClient(region!));
  const common = { client, chainId: env.CHAIN_ID, timeoutMs: deps.timeoutMs };
  const admission = await createKmsAccount({ ...common, keyId: aKey, expectedAddress: aAddr as `0x${string}`, role: 'admission' });
  const provisioner = await createKmsAccount({ ...common, keyId: pKey, expectedAddress: pAddr as `0x${string}`, role: 'provisioner' });
  return { admission, provisioner, mode: 'kms' };
}
