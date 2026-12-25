// @vitest-environment jsdom
// What's New and the feedback widget on the real Optimus page: shown for the installed version, hidden per browser, history, and nothing sent.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELEASE } from '../../src/release.js';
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
    // The installed version's own notes, read from the shipped changelog rather than pinned by wording: a new release must not break this.
    for (const h of RELEASE.changelog.entries.find((e) => e.version === VERSION)!.highlights) expect(card.textContent).toContain(h.title);
    fireEvent.click(within(card).getByRole('button', { name: 'Hide on this browser' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: /What.s new in Optimus/ })).toBeNull());
    cleanup();
    await open('', await backend());
    const more = await screen.findByRole('button', { name: /What.s new in .* and earlier versions/ }); // the page has loaded
    expect(screen.queryByRole('region', { name: /What.s new in Optimus/ })).toBeNull();
    fireEvent.click(more);
    const history = await screen.findByRole('region', { name: 'Optimus release history' });
    expect(history.textContent).toMatch(new RegExp(`${VERSION.replace(/\./g, '\\.')} · installed`));
    expect(history.textContent).toMatch(/1\.0\.1/);
    expect(history.textContent).toMatch(/1\.0\.0/);
  });
});

describe('Report a bug or suggest a feature', () => {
  it('says that opening the GitHub page sends the text, keeps a private report to copy and download, and sends nothing itself', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    await open('', await backend());
    const calls = fetchSpy.mock.calls.length;
    fireEvent.click(await screen.findByRole('button', { name: 'Report a bug or suggest a feature' }));
    const dialog = await screen.findByRole('dialog', { name: 'Send feedback about Optimus' });
    expect(dialog.textContent).toMatch(/Opening this page sends the title and text above to GitHub, in the link/);
    expect(dialog.textContent).toMatch(/posted publicly only when you press Submit/);
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Title' }), { target: { value: 'Synthetic title' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open prefilled GitHub issue' }));
    expect(opened).toHaveBeenCalledTimes(1);
    const url = new URL(String(opened.mock.calls[0]![0]));
    expect(url.origin + url.pathname).toBe('https://github.com/qwickapps/cloudroom-governor/issues/new');
    expect(within(dialog).getByRole('status').textContent).toMatch(/GitHub has received the title and text/);
    fireEvent.click(within(dialog).getByLabelText(/This contains private details/));
    expect(within(dialog).getByRole('status').textContent).toBe('');
    expect(within(dialog).queryByRole('button', { name: /Open prefilled GitHub issue|Open email draft/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Copy text' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Download text' })).toBeTruthy();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls.length).toBe(calls); // the widget itself made no request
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
  it('unticking the details removes them from text edited by hand, and an Opened message does not come back', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    await open('', await backend());
    fireEvent.click(await screen.findByRole('button', { name: 'Report a bug or suggest a feature' }));
    const dialog = await screen.findByRole('dialog', { name: 'Send feedback about Optimus' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Title' }), { target: { value: 'Synthetic title' } });
    const preview = within(dialog).getByLabelText(/Exactly what will be sent/) as HTMLTextAreaElement;
    fireEvent.change(preview, { target: { value: preview.value.replace('(not filled in)', 'Synthetic text, edited by hand.') } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open prefilled GitHub issue' }));
    expect(within(dialog).getByRole('status').textContent).toMatch(/Opened in a new tab/);
    fireEvent.click(within(dialog).getByLabelText(/Include the plugin version, browser and system names/));
    expect(within(dialog).getByRole('status').textContent).toBe('');
    expect(preview.value).not.toMatch(/Details you chose|Optimus 1\.1\.0/);
    expect(preview.value).toMatch(/Synthetic text, edited by hand\./);
    fireEvent.click(within(dialog).getByLabelText(/Include the plugin version, browser and system names/));
    expect(within(dialog).getByRole('status').textContent).toBe('');
  });
});

