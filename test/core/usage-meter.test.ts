// #22: the usage meter must tell unused, unknown and stale apart. Diagnosis (2026-12-20):
// Antigravity's one window ("Weekly limit", 0%) reset exactly seven days after each read, so the
// reset moved with the clock: no use is recorded there. That is "no use recorded", not a measured 0%.
import { describe, expect, it } from 'vitest';
import { quotaView, recordQuota } from '../../src/core/quota.js';
import { getSettings } from '../../src/core/settings.js';
import { memoryDb } from '../helpers.js';

const WEEK = 7 * 86_400_000;
const T = Date.UTC(2026, 11, 20, 9);

function read(db: ReturnType<typeof memoryDb>, at: number, used: number, resetsAt: number, provider = 'acp-antigravity') {
  recordQuota(db, provider, { status: 'ok', windows: [{ label: 'Weekly limit', usedPercent: used, resetsAt }] }, at, getSettings(db));
}

describe('usage meter readings (#22)', () => {
  it('marks a window whose reset moves with each read as no use recorded', () => {
    const db = memoryDb();
    for (const m of [0, 10, 20]) read(db, T + m * 60_000, 0, T + m * 60_000 + WEEK);
    const w = quotaView(db, 'acp-antigravity', T + 20 * 60_000, getSettings(db)).windows[0]!;
    expect(w.noUseRecorded).toBe(true);
  });

  it('does not for a fixed reset at 0%, nor for a moving reset with use on it', () => {
    const db = memoryDb();
    for (const m of [0, 10, 20]) read(db, T + m * 60_000, 0, T + WEEK);
    for (const m of [0, 10, 20]) read(db, T + m * 60_000, 4, T + m * 60_000 + WEEK, 'other');
    expect(quotaView(db, 'acp-antigravity', T + 20 * 60_000, getSettings(db)).windows[0]!.noUseRecorded).toBe(false);
    expect(quotaView(db, 'other', T + 20 * 60_000, getSettings(db)).windows[0]!.noUseRecorded).toBe(false);
  });

  it('needs two reads to say so: one read is a measured reading', () => {
    const db = memoryDb();
    read(db, T, 0, T + WEEK);
    expect(quotaView(db, 'acp-antigravity', T, getSettings(db)).windows[0]!.noUseRecorded).toBe(false);
  });

  it('names the account and the machines it is read on', () => {
    const db = memoryDb();
    read(db, T, 12, T + WEEK, 'claude-code');
    const ins = db.prepare(`INSERT INTO host_accounts (provider, host, account, email, at) VALUES (?, ?, ?, ?, ?)`);
    ins.run('claude-code', '', 'claude-code', 'work@example.com', T);
    ins.run('claude-code', 'mac-1', 'claude-code', 'work@example.com', T);
    ins.run('claude-code', 'mac-2', 'claude-code:home@example.com', 'home@example.com', T);
    const q = quotaView(db, 'claude-code', T, getSettings(db));
    expect(q.email).toBe('work@example.com');
    expect(q.machines).toEqual(['', 'mac-1']);
  });
});
