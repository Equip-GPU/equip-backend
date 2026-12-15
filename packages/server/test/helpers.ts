/** Shared helpers for server database integration tests (dedicated Supabase test project only). */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { loadRegistry } from '@equip-gpu/chain';
import { openTestDatabase, resetAndMigrate, truncateAll, type TestDatabase } from '@equip-gpu/db/testing';
import { seedDevFixtures } from '@equip-gpu/db';
import pino from 'pino';
import { ManualClock } from '../src/clock';
import { EnvSchema, resolveRepoPath } from '../src/env';
import { createSigners } from '../src/signers';
import type { ServiceContext } from '../src/context';

let migrated = false;

export async function freshDb(): Promise<TestDatabase> {
  const t = await openTestDatabase();
  if (!migrated) { await resetAndMigrate(t); migrated = true; } else { await truncateAll(t); }
  return t;
}

export function testEnv(overrides: Record<string, string> = {}) {
  return EnvSchema.parse({ APP_ENV: 'test', NODE_ENV: 'test', ...overrides });
}

export function makeContext(t: TestDatabase, clock = new ManualClock(Date.now()), env = testEnv()): ServiceContext {
  return {
    pool: t.pool, env, clock, registry: loadRegistry(resolveRepoPath(env.CONTRACT_REGISTRY_PATH)), signers: createSigners(env), swap: null,
    logger: pino({ level: 'silent' }),
  };
}

export function sshLine(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  return `ssh-ed25519 ${Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]).toString('base64')}`;
}

/** Creates an attested user with one SSH key; returns ids and a deterministic wallet. */
export async function makeUser(t: TestDatabase, n: number) {
  const id = randomUUID();
  const wallet = `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;
  await t.pool.query(`insert into equip.users (id, wallet_address) values ($1, decode($2,'hex'))`, [id, wallet.slice(2)]);
  await t.pool.query(`insert into equip.eligibility_attestations (user_id, statement_version) values ($1, 'v1')`, [id]);
  const k = await t.pool.query<{ id: string }>(`insert into equip.user_ssh_keys (user_id, name, algorithm, public_key, fingerprint) values ($1,'k','ssh-ed25519',$2,$3) returning id`, [id, sshLine(), `fp-${id}`]);
  return { userId: id, wallet, sshKeyId: k.rows[0]!.id, countryCode: null };
}

export async function seed(t: TestDatabase) {
  await seedDevFixtures(t.pool, 'test');
}
export const repoPath = resolveRepoPath;
