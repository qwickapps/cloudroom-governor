// Two kinds of install exist and Cloudroom checks each recorded step by number, so the one that fits the database is used.
import { createHash } from 'node:crypto';
import { type DB, MAIN_ORDER, MIGRATIONS } from './schema.js';

export function migrationsFor(db: Pick<DB, 'prepare'>): string[] {
  let row: { statement_hash: string | null } | undefined;
  try {
    row = db.prepare('SELECT statement_hash FROM _bb_migrations WHERE id = 63').get() as typeof row;
  } catch {
    return MIGRATIONS; // a new install: no steps recorded yet
  }
  return row?.statement_hash === createHash('sha256').update(MAIN_ORDER[63]!).digest('hex') ? MAIN_ORDER : MIGRATIONS;
}
