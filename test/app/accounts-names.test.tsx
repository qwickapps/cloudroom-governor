// @vitest-environment jsdom
// #36: Accounts on Overview and Settings. One row per account: who it is, its use once, when it
// resets and its state. The rest (where it is read, which lanes use it) is behind a per-account
// Details button that says whether it is open and which panel it opens. Machines are named; a
// Cloudroom host id never shows. Sanitized: made-up ids, names and email.
import { makeHostResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { backend, open, readQuota } from './backend.js';

afterEach(() => cleanup());

const STUDIO = 'host_9f2c41';
const BUILD = 'host_77ab02';
const GONE = 'host_dead00';

async function fleet() {
  const b = await backend({
    accountEmail: 'dev@example.test',
    hosts: {
      s: makeHostResponse({ id: STUDIO, name: 'Studio Mac' }),
      b: makeHostResponse({ id: BUILD, name: 'Build Box', status: 'disconnected' as const }),
    },
  });
  for (const [id, host] of [['t1', STUDIO], ['t2', BUILD], ['t3', GONE]] as const) await b.dispatch(id, { host });
  await readQuota(b.host);
  return b;
}

/** The text a person sees: hidden panels left out. */
function seen(el: Element): string {
  if ((el as HTMLElement).hidden) return '';
  return [...el.childNodes].map((n) => (n.nodeType === 3 ? n.textContent : n.nodeType === 1 ? seen(n as Element) : '')).join(' ');
}
const times = (text: string, re: RegExp) => (text.match(new RegExp(re.source, 'g')) ?? []).length;

async function codexRow(listName: string) {
  const list = await screen.findByRole('list', { name: listName });
  await waitFor(() => expect(within(list).getAllByRole('listitem').some((li) => /Codex/.test(li.textContent ?? ''))).toBe(true));
  return within(list).getAllByRole('listitem').find((li) => /Codex/.test(li.textContent ?? ''))!;
}

/** A Details button that says if it is open and names the panel it opens; the panel is shown only when open. */
function checkDisclosure(row: HTMLElement) {
  const btn = within(row).getByRole('button', { name: /details/i });
  expect(btn.tagName).toBe('BUTTON'); // a native button: Enter and Space work from the keyboard
  expect(btn.getAttribute('type')).toBe('button');
  expect(btn.getAttribute('aria-expanded')).toBe('false');
  const panel = document.getElementById(btn.getAttribute('aria-controls') ?? '');
  expect(panel).not.toBeNull();
  expect(panel!.hidden).toBe(true);
  fireEvent.click(btn);
  expect(btn.getAttribute('aria-expanded')).toBe('true');
  expect(panel!.hidden).toBe(false);
  return panel!;
}

describe('Accounts on Overview (#36)', () => {
  it('one row per account: identity, use once, reset and state; the rest collapsed; machines named', async () => {
    const b = await fleet();
    await open('overview', b);
    const row = await codexRow('Accounts');
    const text = seen(row);
    expect(text).toMatch(/Codex/);
    expect(text).toMatch(/dev@example\.test/);
    // Codex has a weekly window at 40% and a 5-hour one at 20%: each said once.
    expect(times(text, /40%/)).toBe(1);
    expect(times(text, /20%/)).toBe(1);
    expect(text).toMatch(/Resets/);
    // The read-on and used-by lines are not on the row until asked for.
    expect(text).not.toMatch(/Studio Mac|reported by Cloudroom|used by/i);
    const panel = checkDisclosure(row);
    expect(panel.textContent).toMatch(/Studio Mac/);
    expect(panel.textContent).toMatch(/Build Box \(offline\)/);
    expect(panel.textContent).toMatch(/an unknown machine/);
    expect(document.body.textContent).not.toMatch(/host_/);
  });
});

describe('Accounts on Settings (#36)', () => {
  it('one row per account with use, reset and state; where it is read is behind Details, by name', async () => {
    const b = await fleet();
    await open('settings', b);
    const row = await codexRow('Accounts');
    const text = seen(row);
    expect(text).toMatch(/Codex/);
    expect(times(text, /\d+% used/)).toBe(1);
    expect(text).toMatch(/Resets/);
    expect(text).not.toMatch(/Studio Mac|Used by/);
    const panel = checkDisclosure(row);
    expect(panel.textContent).toMatch(/Studio Mac/);
    expect(panel.textContent).toMatch(/Build Box \(offline\)/);
    expect(panel.textContent).toMatch(/an unknown machine/);
    expect(document.body.textContent).not.toMatch(/host_/);
  });
});

describe('Threads names the machine (#36)', () => {
  it('a thread on a machine Cloudroom does not list says "an unknown machine", never its id', async () => {
    const b = await fleet();
    await open('threads/t3', b);
    await screen.findByTestId('optimus-threads');
    await waitFor(() => expect(document.body.textContent).toMatch(/an unknown machine/i));
    expect(document.body.textContent).not.toMatch(/host_/);
  });
});
