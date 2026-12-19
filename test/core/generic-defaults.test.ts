// Raaj, Dec 19: before publishing, nothing in Optimus may assume our own setup (our harnesses,
// local models, accounts or machines). A new install starts generic; an existing one keeps what it has.
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { listPolicies } from '../../src/core/policies.js';
import { listPresets } from '../../src/core/presets.js';
import { MIGRATIONS, runMigrations, SEED_POLICIES, seedPolicies } from '../../src/core/schema.js';

describe('a new install', () => {
  it("starts with only the two accounts every Cloudroom has, and presets on no one's own harness", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    seedPolicies(db, 1);
    expect(listPolicies(db).map((p) => p.id)).toEqual(['claude-code', 'codex']);
    const lanes = listPresets(db).map((p) => p.lanes).join(', ');
    expect(lanes).not.toMatch(/hermes|qwen/i);
    expect(SEED_POLICIES.map((p) => p.id)).toEqual(['claude-code', 'codex']);
  });
});

describe('an install that has run threads', () => {
  it('keeps its presets as they are, Hermes lanes included', () => {
    const db = new Database(':memory:');
    const fix = MIGRATIONS.findIndex((m) => m.includes("SET lanes = 'codex:gpt-6-astra'"));
    expect(fix).toBeGreaterThan(0);
    db.exec('CREATE TABLE _governor_migrations (id INTEGER PRIMARY KEY)');
    MIGRATIONS.slice(0, fix).forEach((sql, i) => {
      db.exec(sql);
      db.prepare('INSERT INTO _governor_migrations (id) VALUES (?)').run(i);
    });
    db.prepare(`INSERT INTO thread_class (thread_id, priority, role, source, first_seen_at) VALUES ('t', 2, 'worker', 'auto', 1)`).run();
    runMigrations(db);
    expect(listPresets(db).find((p) => p.id === 'average')!.lanes).toContain('acp-hermes-lead');
  });
});
