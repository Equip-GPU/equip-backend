import { sql } from 'drizzle-orm';
import { pgSchema, timestamp } from 'drizzle-orm/pg-core';

/** All EQUIP tables live in the `equip` schema (never `public`, so the Supabase Data API never exposes them). */
export const equip = pgSchema('equip');

export const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();
export const updatedAt = () => timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();
export const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** SQL `IN (...)` check helper for status columns mirroring @equip-gpu/shared enums. */
export const inList = (column: string, values: readonly string[]) => sql.raw(`${column} in (${values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ')})`);
export const addrCheck = (column: string) => sql.raw(`octet_length(${column}) = 20`);
export const hashCheck = (column: string) => sql.raw(`octet_length(${column}) = 32`);
