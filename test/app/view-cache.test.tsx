// @vitest-environment jsdom
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { forgetViewMemory } from '../../src/ui/shared.js';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

/** The backend, with each call held until the test lets it through, or failing. */
function gated(b: Awaited<ReturnType<typeof backend>>) {
  let hold = false;
  let fail = false;
  const waiting: (() => void)[] = [];
  const rpc = Object.fromEntries(
    Object.entries(b.rpc).map(([k, f]) => [
      k,
      async (x: unknown) => {
        if (hold) await new Promise<void>((r) => waiting.push(r));
        if (fail) throw new Error('Cloudroom did not answer');
        return (f as (x: unknown) => unknown)(x);
      },
    ]),
  );
  return {
    b: { ...b, rpc: rpc as typeof b.rpc },
    hold: (on: boolean) => void (hold = on),
    fail: (on: boolean) => void (fail = on),
    release: () => waiting.splice(0).forEach((r) => r()),
  };
}

describe('the last good view', () => {
  it('draws a reopened page at once from the last view, with the refresh bar until the new read lands', async () => {
    const g = gated(await backend());
    await open('history', g.b);
    await screen.findByTestId('optimus-history');
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull());
    cleanup();
    g.hold(true);
    await open('history', g.b);
    // Nothing has answered, yet the page is there, with the bar.
    expect(screen.getByTestId('optimus-history')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Refreshing' })).toBeTruthy();
    g.hold(false);
    g.release();
    await waitFor(() => expect(screen.queryByRole('progressbar', { name: 'Refreshing' })).toBeNull());
  });

  it('keeps the view across a reload of the page, from the browser', async () => {
    const g = gated(await backend());
    await open('presets', g.b);
    await screen.findByTestId('optimus-presets');
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull());
    cleanup();
    forgetViewMemory();
    g.hold(true);
    await open('presets', g.b);
    expect(screen.getByTestId('optimus-presets')).toBeTruthy();
    g.hold(false);
    g.release();
  });

  it('says how old the view is when the refresh fails, and drops the note once a read works', async () => {
    const g = gated(await backend());
    await open('history', g.b);
    await screen.findByTestId('optimus-history');
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull());
    cleanup();
    g.fail(true);
    await open('history', g.b);
    expect(screen.getByTestId('optimus-history')).toBeTruthy();
    const note = await screen.findByText(/^Showing the view from a moment ago\. Optimus couldn't refresh it: Cloudroom did not answer\. It keeps trying\.$/);
    expect(note.getAttribute('role')).toBe('status');
    expect(screen.queryByRole('progressbar', { name: 'Refreshing' })).toBeNull();
    cleanup();
    g.fail(false);
    await open('history', g.b);
    await waitFor(() => expect(screen.queryByText(/^Showing the view from/)).toBeNull());
  });

  it('opens with the loading skeleton when there is no view yet, and no bar', async () => {
    const g = gated(await backend());
    g.hold(true);
    await open('', g.b);
    expect(screen.getByRole('status', { name: 'Loading' })).toBeTruthy();
    expect(screen.queryByRole('progressbar', { name: 'Refreshing' })).toBeNull();
    g.hold(false);
    g.release();
  });
});
