// @vitest-environment jsdom
// What's New and the feedback widget on the real Optimus page: shown for the installed version, hidden per browser, history, and nothing sent.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VERSION } from '../../src/version.js';
import { backend, open } from './backend.js';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("What's New on Overview", () => {
  it('shows the installed version, hides on this browser, stays hidden after a remount, and keeps the history one click away', async () => {
    await open('', await backend());
    const card = await screen.findByRole('region', { name: new RegExp(`What.s new in Optimus ${VERSION.replace(/\./g, '\\.')}`) });
    expect(card.textContent).toMatch(/Run an account ahead of its pace, and no conversation too big for its model/);
    fireEvent.click(within(card).getByRole('button', { name: 'Hide on this browser' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: /What.s new in Optimus/ })).toBeNull());
    cleanup();
    await open('', await backend());
    const more = await screen.findByRole('button', { name: /What.s new in .* and earlier versions/ }); // the page has loaded
    expect(screen.queryByRole('region', { name: /What.s new in Optimus/ })).toBeNull();
    fireEvent.click(more);
    const history = await screen.findByRole('region', { name: 'Optimus release history' });
    expect(history.textContent).toMatch(new RegExp(`${VERSION.replace(/\./g, '\\.')} · installed`));
    expect(history.textContent).toMatch(/Installs from either branch upgrade cleanly/);
    expect(history.textContent).toMatch(/1\.0\.1/);
    expect(history.textContent).toMatch(/1\.0\.0/);
  });
});

describe('review fixes on the real page', () => {
  it('Hide holds for the visit even when the browser refuses writes', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    await open('', await backend());
    const card = await screen.findByRole('region', { name: /What.s new in Optimus/ });
    fireEvent.click(within(card).getByRole('button', { name: 'Hide on this browser' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: /What.s new in Optimus/ })).toBeNull());
  });
});

