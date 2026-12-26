import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/**
 * Cloudroom's own migrate (bb.storage.migrate): statement index = migration id, each statement's
 * hash recorded, and a changed or reused index refused, as the host does.
 */
function hostMigrate(db: Database.Database, statements: string[]): void {
  db.exec('CREATE TABLE IF NOT EXISTS _bb_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL)');
  const recorded = new Map((db.prepare('SELECT id, hash FROM _bb_migrations').all() as { id: number; hash: string }[]).map((r) => [r.id, r.hash]));
  db.transaction(() => {
    statements.forEach((sql, i) => {
      const hash = createHash('sha256').update(sql).digest('hex');
      const had = recorded.get(i);
      if (had !== undefined) {
        if (had !== hash) throw new Error(`migration ${i} does not match the recorded statement; append a new migration instead of changing or reusing an index`);
        return;
      }
      db.exec(sql);
      db.prepare('INSERT INTO _bb_migrations (id, hash) VALUES (?, ?)').run(i, hash);
    });
  })();
}

const shipped = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'shipped-migrations.json'), 'utf8')) as { builds: Record<string, number>; statements: string[] };

describe('upgrading an installed build', () => {
  it('adds the saved refusal count without losing an existing switch deadline', () => {
    const db = new Database(':memory:');
    const at = MIGRATIONS.findIndex(sql => sql.includes('ADD COLUMN refusal_count'));
    expect(at).toBeGreaterThan(0);
    hostMigrate(db, MIGRATIONS.slice(0, at));
    db.exec(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, reason, next_at)
             VALUES ('t', 'p:m', 2, 0, 60000, 'refused', 360000)`);
    hostMigrate(db, MIGRATIONS);
    hostMigrate(db, MIGRATIONS);
    expect(db.prepare('SELECT * FROM reroute_guard').get()).toMatchObject({
      target: 'p:m', reason: 'refused', count: 2, next_at: 360000, refusal_count: 0,
    });
    db.close();
  });

  it('keeps every migration a shipped build recorded, word for word, and only appends', () => {
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(shipped.statements.length);
    shipped.statements.forEach((sql, i) => expect(MIGRATIONS[i], `migration ${i}`).toBe(sql));
  });

  for (const [build, count] of Object.entries(shipped.builds)) {
    it(`upgrades over build ${build} as Cloudroom migrates`, () => {
      const db = new Database(':memory:');
      hostMigrate(db, shipped.statements.slice(0, count));
      db.exec(`INSERT INTO presets (id, name, lanes, updated_at) VALUES ('mine', 'Mine', 'codex', 1)`);
      expect(() => hostMigrate(db, MIGRATIONS)).not.toThrow();
      // What the earlier build saved is still there.
      expect(db.prepare(`SELECT name FROM presets WHERE id = 'mine'`).get()).toEqual({ name: 'Mine' });
      expect(() => hostMigrate(db, MIGRATIONS)).not.toThrow();
    });
  }

  it('refuses a build that edits a shipped migration (what happened to 2e84aa4)', () => {
    const db = new Database(':memory:');
    hostMigrate(db, shipped.statements);
    const edited = [...MIGRATIONS];
    edited[46] = edited[46]!.replace(/acp-hermes-lead/g, 'acp-hermes-agent');
    expect(() => hostMigrate(db, edited)).toThrow(/migration 46 does not match/);
  });
});
