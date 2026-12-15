/**
 * Seeds the token rows for a deployed MOCK asset set (local Anvil 31337 or Robinhood testnet 46630) so
 * quotes, admission and GPI use the real deployed MockUSDG/MockANT addresses. TESTNET AND LOCAL ONLY:
 * refuses unless APP_ENV is local/test, the database marker is development/test and the registry is a
 * mock-asset deployment. Prices are mock values derived from the deployed MockSwapRouter rate, labelled
 * `mock`; they are not market prices.
 */
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { createDb } from './client';
import { DatabaseGuardError, readMarker } from './guard';
import { tokenPrices, tokens } from './schema';

export interface ChainMockAsset { address: `0x${string}`; symbol: string; decimals: number; kind: 'stablecoin' | 'stock_token'; priceUsd6: bigint }

export async function seedChainMockAssets(pool: pg.Pool, appEnv: string, chainId: number, assets: ChainMockAsset[], now = new Date()): Promise<number> {
  if (appEnv !== 'local' && appEnv !== 'test') throw new DatabaseGuardError('Chain mock assets can only be seeded with APP_ENV=local or APP_ENV=test');
  if (chainId !== 31337 && chainId !== 46630) throw new DatabaseGuardError('Chain mock assets are only allowed on Anvil (31337) or testnet (46630)');
  const marker = await readMarker(pool);
  if (marker !== 'development' && marker !== 'test') throw new DatabaseGuardError(`Refusing to seed: database marker is ${marker ?? 'missing'}`);
  const db = createDb(pool);
  return db.transaction(async (tx) => {
    for (const a of assets) {
      const name = a.kind === 'stablecoin' ? 'Mock USDG (testnet, no value)' : `Mock ${a.symbol.replace(/^m/, '')} (testnet, not a real stock token)`;
      const [row] = await tx.insert(tokens).values({
        chainId, address: a.address, symbol: a.symbol, name, decimals: a.decimals, kind: a.kind,
        paymentEnabled: true, collateralEnabled: a.kind === 'stock_token', status: 'enabled', simulated: true,
        verification: { source: 'deployment registry (on-chain checks)', verified: true, mock: true, chainId },
      }).onConflictDoUpdate({ target: [tokens.chainId, tokens.address], set: { symbol: a.symbol, name, decimals: a.decimals, status: 'enabled', updatedAt: now } }).returning({ id: tokens.id });
      if (row) await tx.insert(tokenPrices).values({ tokenId: row.id, priceUsd: sql`${a.priceUsd6.toString()}::numeric / 1000000`, source: 'mock', observedAt: now }).onConflictDoNothing();
    }
    return assets.length;
  });
}
