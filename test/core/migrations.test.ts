import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, runMigrations } from '../../src/core/schema.js';

const tables = (db: Database.Database) => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name);

describe('migrations', () => {
  it('runs on a new database and again without change', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['presets', 'changes', 'upstreams', 'provider_health']));
    expect((db.prepare('SELECT COUNT(*) AS n FROM _governor_migrations').get() as { n: number }).n).toBe(MIGRATIONS.length);
  });

  it('repairs a database where another build ran a different migration at the same number', () => {
    // A build of main ran its own migration 45 (provider_health); this build has presets there.
    const db = new Database(':memory:');
    const first = MIGRATIONS.findIndex((m) => /CREATE TABLE IF NOT EXISTS presets/.test(m));
    db.exec('CREATE TABLE _governor_migrations (id INTEGER PRIMARY KEY)');
    db.transaction(() => {
      for (let i = 0; i < first; i++) {
        db.exec(MIGRATIONS[i]!);
        db.prepare('INSERT INTO _governor_migrations (id) VALUES (?)').run(i);
      }
      db.exec(MIGRATIONS.find((m) => /provider_health/.test(m))!);
      db.prepare('INSERT INTO _governor_migrations (id) VALUES (?)').run(first);
    })();
    runMigrations(db);
    expect(tables(db)).toEqual(expect.arrayContaining(['presets', 'model_caps', 'changes', 'upstreams', 'provider_health']));
    // The seed rows ran (their number was free), and added columns exist.
    expect((db.prepare('SELECT COUNT(*) AS n FROM presets').get() as { n: number }).n).toBe(4);
    const cols = (db.prepare('PRAGMA table_info(model_caps)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['display_name', 'is_default']));
  });

  it("doesn't seed a deleted preset again on the next start", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec(`DELETE FROM presets WHERE id = 'average'`);
    runMigrations(db);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM presets WHERE id = 'average'`).get() as { n: number }).n).toBe(0);
  });
});
