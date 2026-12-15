/** Wallet identity, SIWE nonces, sessions, attestations, SSH keys and admins (UF-04, UF-06, UF-16). */
import { sql } from 'drizzle-orm';
import { check, index, integer, primaryKey, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { addr, bytes } from '../types';
import { addrCheck, createdAt, inList, equip, ts, updatedAt } from './common';

export const users = equip.table('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  walletAddress: addr('wallet_address').notNull(),
  status: text('status').notNull().default('active'),
  blockedReason: text('blocked_reason'),
  lastLoginAt: ts('last_login_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('users_wallet_address_key').on(t.walletAddress),
  check('users_status_check', inList('status', ['active', 'blocked'])),
  check('users_wallet_address_len', addrCheck('wallet_address')),
]);

export const authNonces = equip.table('auth_nonces', {
  nonce: text('nonce').primaryKey(),
  walletAddress: addr('wallet_address').notNull(),
  chainId: integer('chain_id').notNull(),
  domain: text('domain').notNull(),
  issuedAt: ts('issued_at').notNull(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  ipHash: bytes('ip_hash'),
  createdAt: createdAt(),
}, (t) => [
  index('auth_nonces_expires_idx').on(t.expiresAt),
  check('auth_nonces_wallet_len', addrCheck('wallet_address')),
  check('auth_nonces_expiry_after_issue', sql`expires_at > issued_at`),
]);

export const sessions = equip.table('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: bytes('token_hash').notNull(),
  chainId: integer('chain_id').notNull(),
  expiresAt: ts('expires_at').notNull(),
  idleExpiresAt: ts('idle_expires_at').notNull(),
  revokedAt: ts('revoked_at'),
  uaHash: bytes('ua_hash'),
  ipHash: bytes('ip_hash'),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('sessions_token_hash_key').on(t.tokenHash),
  index('sessions_user_idx').on(t.userId),
  check('sessions_token_hash_len', sql`octet_length(token_hash) = 32`),
]);

export const eligibilityAttestations = equip.table('eligibility_attestations', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  statementVersion: text('statement_version').notNull(),
  countryCode: text('country_code'),
  attestedAt: ts('attested_at').notNull().defaultNow(),
  createdAt: createdAt(),
}, (t) => [
  index('eligibility_user_idx').on(t.userId),
  check('eligibility_country_len', sql`country_code is null or char_length(country_code) = 2`),
]);

export const userSshKeys = equip.table('user_ssh_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  algorithm: text('algorithm').notNull(),
  publicKey: text('public_key').notNull(),
  fingerprint: text('fingerprint').notNull(),
  revokedAt: ts('revoked_at'),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('user_ssh_keys_user_fingerprint_key').on(t.userId, t.fingerprint),
  check('user_ssh_keys_algorithm_check', inList('algorithm', ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'])),
]);

export const adminUsers = equip.table('admin_users', {
  id: uuid('id').primaryKey().defaultRandom(),
  walletAddress: addr('wallet_address').notNull(),
  role: text('role').notNull(),
  disabledAt: ts('disabled_at'),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('admin_users_wallet_key').on(t.walletAddress),
  check('admin_users_role_check', inList('role', ['viewer', 'operator', 'finance'])),
  check('admin_users_wallet_len', addrCheck('wallet_address')),
]);

export const idempotencyKeys = equip.table('idempotency_keys', {
  scope: text('scope').notNull(),
  key: text('key').notNull(),
  requestHash: bytes('request_hash').notNull(),
  statusCode: integer('status_code'),
  response: text('response'),
  expiresAt: ts('expires_at').notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.scope, t.key] }), index('idempotency_expires_idx').on(t.expiresAt)]);
