import { createFakePluginHost } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { migrationsFor } from '../../src/core/migration-order.js';
import { MAIN_ORDER, MIGRATIONS } from '../../src/core/schema.js';

/** Cloudroom's own storage: an install that recorded `installed`, then this build starting on it. */
function upgrade(installed: readonly string[]) {
  const { bb } = createFakePluginHost({ pluginId: 'usage-governor' });
  const db = bb.storage.database();
  if (installed.length) bb.storage.migrate(db, [...installed]);
  const order = migrationsFor(db);
  bb.storage.migrate(db, order);
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((t) => t.name);
  return { order, tables };
}
const all = ['lane_blocks', 'parent_told', 'paid_keys', 'reroute_guard'];

describe('both orders of storage steps', () => {
  it('a new install and a rupa install use rupa’s order', () => {
    for (const installed of [[], MIGRATIONS.slice(0, 65), MIGRATIONS]) {
      const { order, tables } = upgrade(installed);
      expect(order).toBe(MIGRATIONS);
      expect(tables).toEqual(expect.arrayContaining(all));
    }
  });

  it('an install from main keeps main’s order and gets rupa’s tables after it', () => {
    for (const steps of [64, 80, MAIN_ORDER.length]) {
      const { order, tables } = upgrade(MAIN_ORDER.slice(0, steps));
      expect(order).toBe(MAIN_ORDER);
      expect(tables).toEqual(expect.arrayContaining(all));
    }
  });

  it('an install from before the orders parted takes either, and later steps follow in both', () => {
    expect(upgrade(MIGRATIONS.slice(0, 63)).order).toBe(MIGRATIONS);
    expect(MAIN_ORDER.slice(0, 63)).toEqual(MIGRATIONS.slice(0, 63));
    expect(MAIN_ORDER.slice(103)).toEqual(MIGRATIONS.slice(103));
    expect([...MAIN_ORDER].sort()).toEqual([...MIGRATIONS].sort());
  });
});
