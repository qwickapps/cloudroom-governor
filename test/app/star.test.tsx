// @vitest-environment jsdom
// The one-time "Star on GitHub" offer: after something useful, once, dismissible, with a permanent opt-out, a plain link and nothing automatic.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markUseful, resetStar, starState, STAR_REPO_URL } from '../../src/ui/star.js';
import { StarPrompt } from '../../src/ui/StarPrompt.js';
import { backend, open } from './backend.js';

beforeEach(() => resetStar());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Something worked, as the page reports it (outside a click, so React is told to flush). */
const useful = () => act(() => markUseful());
const offer = () => screen.queryByRole('region', { name: 'Star Optimus on GitHub' });

describe('the star offer', () => {
  it('shows nothing until something has worked, then once, with a plain link to the official repository', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const opened = vi.spyOn(window, 'open');
    render(<StarPrompt />);
    expect(offer()).toBeNull();
    useful();
    expect(offer()).not.toBeNull();
    const link = screen.getByRole('link', { name: 'Star on GitHub' }) as HTMLAnchorElement;
    expect(link.href).toBe('https://github.com/qwickapps/cloudroom-governor');
    expect(STAR_REPO_URL).toBe(link.href);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    expect(link.rel).toContain('noreferrer');
    // Nothing stars, fetches or opens by itself.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });

  it('Not now closes it for good: another success does not bring it back, here or after a reload', () => {
    render(<StarPrompt />);
    useful();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(offer()).toBeNull();
    expect(starState()).toBe('dismissed');
    useful();
    expect(offer()).toBeNull();
    cleanup();
    render(<StarPrompt />);
    useful();
    expect(offer()).toBeNull();
    expect(localStorage.getItem('optimus.star')).toBe('dismissed');
  });

  it("Don't ask again is permanent, and going to GitHub counts as done without checking anything", () => {
    render(<StarPrompt />);
    useful();
    fireEvent.click(screen.getByRole('button', { name: "Don't ask again" }));
    expect(starState()).toBe('optout');
    useful();
    expect(offer()).toBeNull();
    cleanup();
    resetStar();
    render(<StarPrompt />);
    useful();
    const link = screen.getByRole('link', { name: 'Star on GitHub' });
    fireEvent.click(link);
    expect(starState()).toBe('starred');
    expect(offer()).toBeNull();
  });

  it('a browser that cannot keep the choice is never offered the star (Don\'t ask again could not last)', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('no', 'SecurityError'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    render(<StarPrompt />);
    useful();
    useful();
    expect(offer()).toBeNull();
    expect(starState()).toBe('new');
  });

  it('storage that accepts a write but returns nothing is also treated as unable to keep it', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => null);
    render(<StarPrompt />);
    useful();
    expect(offer()).toBeNull();
  });
});

describe('on the real page', () => {
  it('a usage reset marked used is a success that offers the star; a failed one is not', async () => {
    const b = await backend();
    await b.rpc['resets.add']({ account: 'claude-code', expiresAt: Date.now() + 5 * 86_400_000, note: null });
    await open('', b);
    expect(offer()).toBeNull();
    const used = await screen.findByRole('button', { name: 'I used it' });
    fireEvent.click(used);
    await waitFor(() => expect(offer()).not.toBeNull());
  });
});
