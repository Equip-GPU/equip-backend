/**
 * Column types (ARCHITECTURE.md §7.3): addr = bytea(20), hash32 = bytea(32), u256 = numeric(78,0)
 * mapped to bigint (never JavaScript Number), timestamps are timestamptz (UTC).
 */
import { customType } from 'drizzle-orm/pg-core';

export const u256 = customType<{ data: bigint; driverData: string }>({
  dataType: () => 'numeric(78,0)',
  toDriver: (v) => {
    if (typeof v !== 'bigint') throw new TypeError('u256 columns require bigint values');
    return v.toString();
  },
  fromDriver: (v) => BigInt(v),
});

const hexBytes = (len: number) => customType<{ data: `0x${string}`; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: (v) => {
    if (!new RegExp(`^0x[0-9a-fA-F]{${len * 2}}$`).test(v)) throw new TypeError(`Expected ${len}-byte hex value`);
    return Buffer.from(v.slice(2), 'hex');
  },
  fromDriver: (v) => `0x${Buffer.from(v).toString('hex')}` as `0x${string}`,
});

export const addr = hexBytes(20);
export const hash32 = hexBytes(32);

export const bytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

/** Hex helpers for raw SQL parameters. */
export const hexToBuf = (v: string): Buffer => Buffer.from(v.replace(/^0x/, ''), 'hex');
export const bufToHex = (v: Buffer | Uint8Array): `0x${string}` => `0x${Buffer.from(v).toString('hex')}` as `0x${string}`;
