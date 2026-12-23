// @vitest-environment jsdom
// A held message that is not waiting for capacity (its move was refused, or its queued message asks for another model) is shown as
// stuck, in the thread list, the overview and Why: never as a message that "starts by itself when there is room".
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { DB } from '../../src/core/schema.js';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

async function fleet() {
  let db!: DB;
  const b = await backend({ machine: true, hermes: true, threadStatus: 'idle', seed: (d) => { db = d; } });
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    await b.dispatch(id, { parent: 'lead' });
    b.clock.advance(2000);
  }
  return { b, db };
}

describe('stuck versus capacity', () => {
  it('explains a stuck message as not waiting for capacity, and a capacity wait as one that starts by itself', async () => {
    const { b, db } = await fleet();
    db.prepare(`UPDATE waiters SET stuck = 1, reason = ? WHERE thread_id = 'd'`).run("Lightweight is its preset, but Cloudroom will not switch a thread while its turn is pending or running; asking again in 15 s");
    const stuck = (await b.rpc['threads.explain']({ threadId: 'd' })) as { state: string; summary: string; waiting: { stuck: boolean } };
    expect(stuck).toMatchObject({ state: 'waiting', waiting: { stuck: true } });
    expect(stuck.summary).toMatch(/It is not waiting for capacity and will not start by itself: remove the message and send it again \(before picking a model, which pins the thread\)/);
    const cap = (await b.rpc['threads.explain']({ threadId: 'e' })) as { summary: string; waiting: { stuck: boolean } };
    expect(cap.waiting.stuck).toBe(false);
    expect(cap.summary).not.toMatch(/not waiting for capacity/);
  });

  it('shows stuck and capacity waits differently on the Threads page and the Overview', async () => {
    const { b, db } = await fleet();
    db.prepare(`UPDATE waiters SET stuck = 1, reason = 'its queued message still asks for another model' WHERE thread_id = 'd'`).run();
    await open('threads', b);
    await waitFor(() => expect(document.body.textContent).toMatch(/Stuck, not waiting for capacity: its queued message still asks for another model\. It will not start by itself: remove the message and send it again \(before picking a model, which pins the thread\)\./));
    expect(document.body.textContent).toMatch(/It starts by itself when there is room\./); // the capacity waits keep their wording
    cleanup();
    await open('overview', b);
    const rows = await screen.findAllByText(/Stuck, not waiting for capacity/);
    expect(rows.length).toBe(1);
    expect(within(rows[0]!.closest('.op-list-row') as HTMLElement).getByText(/its queued message still asks for another model/)).toBeTruthy();
  });

  it('a refused switch that Optimus asks again is Retrying, not Stuck, and does not promise a start', async () => {
    const { b, db } = await fleet();
    db.prepare(`UPDATE waiters SET stuck = 1, reason = 'Cloudroom will not switch a thread while its turn is pending or running', send_at = ? WHERE thread_id = 'd'`).run(Date.UTC(2026, 11, 23, 20, 5));
    db.prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES ('d', 'p:m', 1, 0, 0, 0, 'refused', ?)`).run(Date.UTC(2026, 11, 23, 20, 5));
    const explained = (await b.rpc['threads.explain']({ threadId: 'd' })) as { summary: string; waiting: { stuck: boolean } };
    expect(explained.waiting.stuck).toBe(false);
    expect(explained.summary).toMatch(/Cloudroom refused the switch.*It is asked again at 20:05 UTC; after three refusals it is marked stuck/);
    await open('threads', b);
    await waitFor(() => expect(document.body.textContent).toMatch(/Switch refused for .*asking again at 20:05 UTC.*It is asked again\. If the switch is accepted but the queued message still asks for another model, it is marked stuck and needs a resend; after three refusals it is marked stuck too/));
    expect(document.body.textContent).not.toMatch(/Stuck, not waiting for capacity/);
    expect(screen.getAllByText('Retrying').length).toBeGreaterThan(0);
  });

  it('three refusals in a row is Stuck, not Retrying: the pending turn may be the message itself, so it does not say Nothing to do', async () => {
    const { b, db } = await fleet();
    db.prepare(`UPDATE waiters SET stuck = 1, reason = 'Cloudroom will not switch a thread while its turn is pending or running', send_at = ? WHERE thread_id = 'd'`).run(Date.UTC(2026, 11, 23, 20, 5));
    db.prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES ('d', 'p:m', 3, 0, 0, 1, 'refused', ?)`).run(Date.UTC(2026, 11, 23, 20, 5));
    const explained = (await b.rpc['threads.explain']({ threadId: 'd' })) as { summary: string; waiting: { stuck: boolean } };
    expect(explained.waiting.stuck).toBe(true);
    expect(explained.summary).toMatch(/Cloudroom refused the switch 3 times: the pending turn may be this message itself, so no retry will end it/);
    await open('threads', b);
    await waitFor(() => expect(document.body.textContent).toMatch(/Switch refused 3 times over .*the pending turn may be this message itself, so it will not start by itself/));
    expect(document.body.textContent).not.toMatch(/Nothing to do/);
    expect(screen.queryByText('Retrying')).toBeNull();
  });

  it('the page makes no promise to start for a stuck, switching, held or retrying message, and does not offer waiting or Urgent for it', async () => {
    const { b, db } = await fleet();
    // d: stuck. e: a capacity wait for contrast.
    db.prepare(`UPDATE waiters SET stuck = 1, reason = 'remove it and send it again' WHERE thread_id = 'd'`).run();
    db.prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES ('d', 'p:m', 3, 0, 0, 1, 'moved', NULL)`).run();
    await open('threads/d', b);
    const panel = () => document.querySelector('[data-testid="optimus-threads"] .op-split-detail') as HTMLElement;
    await waitFor(() => expect(panel().textContent).toMatch(/It will not necessarily start by itself/));
    await waitFor(() => expect(panel().textContent).toMatch(/It needs you/));
    expect(panel().textContent).not.toMatch(/It starts by itself when there is room/);
    expect(panel().textContent).not.toMatch(/It starts as soon as there's room|Keep waiting|Start now as Urgent/);
    expect(panel().textContent).toMatch(/Waiting will not start it\. A queued message keeps the model it was queued with/);
    expect(panel().textContent).toMatch(/Remove the message in Cloudroom and send it again\. Do that before picking a model/);
    cleanup();
    await open('threads/e', b);
    await waitFor(() => expect(panel().textContent).toMatch(/It starts by itself when there is room/));
    await waitFor(() => expect(panel().textContent).toMatch(/Keep waiting/)); // a capacity wait keeps its options
  });

  it('Needs attention does not say a retried or held message starts by itself', async () => {
    const { b, db } = await fleet();
    db.prepare(`DELETE FROM waiters WHERE thread_id NOT IN ('d', 'e')`).run();
    db.prepare(`UPDATE waiters SET stuck = 1, reason = 'x' WHERE thread_id IN ('d', 'e')`).run();
    db.prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES ('d', 'p:m', 1, 0, 0, 0, 'refused', ?)`).run(Date.UTC(2026, 11, 23, 20, 5));
    db.prepare(`INSERT INTO reroute_guard (thread_id, target, count, first_at, last_at, stuck, reason, next_at) VALUES ('e', '', 1, 0, 0, 0, 'unverified', ?)`).run(Date.UTC(2026, 11, 23, 20, 5));
    await open('threads', b);
    await waitFor(() => expect(document.body.textContent).toMatch(/If the switch is accepted but the queued message still asks for another model, it is marked stuck and needs a resend/));
    expect(document.body.textContent).toMatch(/if its queued message still asks for a model the preset does not list, it will be marked stuck and needs a resend/);
    expect(document.body.textContent).not.toMatch(/it starts once the switch is accepted|it starts when a preset model can be verified/);
  });
});

