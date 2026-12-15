/** Providers, SKUs, availability, tokens and price observations (UF-07, UF-08, UF-10). */
import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, index, integer, jsonb, numeric, primaryKey, smallint, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { addr, hash32, u256 } from '../types';
import { addrCheck, createdAt, hashCheck, inList, equip, ts, updatedAt } from './common';

export const providers = equip.table('providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  onchainProviderId: hash32('onchain_provider_id').notNull(),
  slug: text('slug').notNull(),
  displayName: text('display_name').notNull(),
  adapter: text('adapter').notNull(),
  mode: text('mode').notNull(),
  supplyModel: text('supply_model').notNull(),
  payoutAddress: addr('payout_address').notNull(),
  status: text('status').notNull().default('active'),
  metadataUri: text('metadata_uri'),
  sla: jsonb('sla'),
  capabilities: jsonb('capabilities'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('providers_onchain_id_key').on(t.onchainProviderId),
  uniqueIndex('providers_slug_key').on(t.slug),
  check('providers_adapter_check', inList('adapter', ['simulated', 'runpod', 'direct_host'])),
  check('providers_mode_check', inList('mode', ['mock', 'sandbox', 'live'])),
  check('providers_supply_model_check', inList('supply_model', ['reseller', 'direct_usdg'])),
  check('providers_status_check', inList('status', ['active', 'paused', 'deactivated'])),
  check('providers_payout_len', addrCheck('payout_address')),
  check('providers_onchain_id_len', hashCheck('onchain_provider_id')),
  // A simulated adapter can only ever be in mock mode (never presented as live supply).
  check('providers_simulated_is_mock', sql`adapter <> 'simulated' or mode = 'mock'`),
]);

export const skus = equip.table('skus', {
  id: uuid('id').primaryKey().defaultRandom(),
  onchainSkuId: hash32('onchain_sku_id').notNull(),
  providerId: uuid('provider_id').notNull().references(() => providers.id, { onDelete: 'restrict' }),
  providerOfferingRef: text('provider_offering_ref').notNull(),
  gpuModel: text('gpu_model').notNull(),
  vramGb: integer('vram_gb').notNull(),
  vcpu: integer('vcpu').notNull(),
  ramGb: integer('ram_gb').notNull(),
  storage: text('storage').notNull(),
  /** Pre-installed software shown to buyers, for example `Ubuntu 22.04 · PyTorch 2.4 · CUDA 12.4` (null = not stated). */
  software: text('software'),
  network: text('network').notNull(),
  regionCode: text('region_code').notNull(),
  pricePerUnitHour: u256('price_per_unit_hour').notNull(),
  providerCostPerHour: u256('provider_cost_per_hour'),
  bufferBps: integer('buffer_bps').notNull().default(0),
  maxUnitsPerOrder: integer('max_units_per_order').notNull(),
  status: text('status').notNull().default('draft'),
  onchainSyncedBlock: bigint('onchain_synced_block', { mode: 'bigint' }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('skus_onchain_id_key').on(t.onchainSkuId),
  index('skus_status_price_idx').on(t.status, t.pricePerUnitHour, t.id),
  index('skus_provider_idx').on(t.providerId),
  check('skus_status_check', inList('status', ['draft', 'active', 'paused', 'retired'])),
  check('skus_price_positive', sql`price_per_unit_hour > 0`),
  check('skus_units_positive', sql`max_units_per_order between 1 and 64`),
  check('skus_onchain_id_len', hashCheck('onchain_sku_id')),
]);

export const skuPriceHistory = equip.table('sku_price_history', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  skuId: uuid('sku_id').notNull().references(() => skus.id, { onDelete: 'restrict' }),
  price: u256('price').notNull(),
  effectiveAt: ts('effective_at').notNull(),
  txHash: hash32('tx_hash'),
  createdAt: createdAt(),
}, (t) => [index('sku_price_history_sku_idx').on(t.skuId, t.effectiveAt)]);

export const availabilitySnapshots = equip.table('availability_snapshots', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  skuId: uuid('sku_id').notNull().references(() => skus.id, { onDelete: 'restrict' }),
  availableUnits: integer('available_units'),
  totalUnits: integer('total_units'),
  observedAt: ts('observed_at').notNull(),
  source: text('source').notNull(),
  createdAt: createdAt(),
}, (t) => [
  index('availability_sku_observed_idx').on(t.skuId, t.observedAt.desc()),
  check('availability_source_check', inList('source', ['provider_api', 'mock'])),
  check('availability_nonnegative', sql`available_units is null or available_units >= 0`),
]);

export const tokens = equip.table('tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  chainId: integer('chain_id').notNull(),
  address: addr('address').notNull(),
  symbol: text('symbol').notNull(),
  name: text('name').notNull(),
  decimals: smallint('decimals').notNull(),
  kind: text('kind').notNull(),
  supportsScaledUi: boolean('supports_scaled_ui').notNull().default(false),
  paymentEnabled: boolean('payment_enabled').notNull().default(false),
  collateralEnabled: boolean('collateral_enabled').notNull().default(false),
  priceFeed: addr('price_feed'),
  status: text('status').notNull().default('disabled'),
  verification: jsonb('verification'),
  simulated: boolean('simulated').notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  uniqueIndex('tokens_chain_address_key').on(t.chainId, t.address),
  check('tokens_kind_check', inList('kind', ['stablecoin', 'stock_token'])),
  check('tokens_status_check', inList('status', ['enabled', 'disabled', 'issuer_paused'])),
  check('tokens_decimals_range', sql`decimals between 0 and 36`),
  check('tokens_address_len', addrCheck('address')),
]);

export const tokenPrices = equip.table('token_prices', {
  tokenId: uuid('token_id').notNull().references(() => tokens.id, { onDelete: 'restrict' }),
  priceUsd: numeric('price_usd', { precision: 38, scale: 18 }).notNull(),
  source: text('source').notNull(),
  roundId: text('round_id'),
  observedAt: ts('observed_at').notNull(),
  createdAt: createdAt(),
}, (t) => [
  primaryKey({ columns: [t.tokenId, t.observedAt] }),
  check('token_prices_positive', sql`price_usd > 0`),
  check('token_prices_source_check', inList('source', ['mock', 'chainlink', 'verified_alternative'])),
]);
