// The database schema, applied by the server itself when it starts.
//
// Both the server (index.ts) and the standalone script (migrate.ts) go through this one function,
// so "which migrations does a deploy run, and from where" has a single answer. The library migrator
// records every applied version in drizzle.__drizzle_migrations and skips what is already there, so
// running this on every boot is a no-op once the schema is current, and the whole pending set is
// applied in one transaction: it is all or nothing.
import path from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { db } from './index.ts';

/** The committed migrations: server/drizzle, next to this file's package. */
export const migrationsFolder = path.resolve(import.meta.dirname, '../../drizzle');

/**
 * Applies every migration the database has not seen yet. Resolves when the schema is up to date and
 * throws (with what the database said) when it is not — the caller decides what a failure means.
 */
export async function applyMigrations(folder: string = migrationsFolder): Promise<void> {
  await migrate(db, { migrationsFolder: folder });
}

/**
 * The reason a step failed, in one line. The driver wraps a database error in "cause", and that is
 * the message an operator needs ("relation users already exists"); the wrapper's own text repeats
 * the whole query, which is not worth a log page.
 */
export function failureReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof AggregateError) {
    const first = cause.errors.find((err) => err instanceof Error && err.message.trim() !== '');
    if (first instanceof Error) return first.message;
  }
  if (cause instanceof Error && cause.message.trim() !== '') return cause.message;
  return error.message;
}
