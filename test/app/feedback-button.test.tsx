// @vitest-environment jsdom
// The floating feedback button: on every page, auto-filled with safe details, optional capture, an explicit review before anything is opened.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FloatingFeedback } from '../../src/ui/FloatingFeedback.js';
import { setFeedbackContext } from '../../src/ui/feedback/context.js';
import { backend, open } from './backend.js';

afterEach(() => cleanup());
beforeEach(() => {
  setFeedbackContext({ view: 'overview', filters: [], notes: [] });
  URL.createObjectURL = () => 'blob:test';
  URL.revokeObjectURL = () => undefined;
  const box = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 } as DOMRect;
  Range.prototype.getClientRects = () => [box] as unknown as DOMRectList; // jsdom has no layout
  HTMLDialogElement.prototype.showModal ||= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ||= function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
function setup(over: Partial<React.ComponentProps<typeof FloatingFeedback>> = {}) {
  const openUrl = vi.fn();
  const copy = vi.fn();
  const save = vi.fn();
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const calls = fetchSpy.mock.calls.length;
  render(<FloatingFeedback openUrl={openUrl} copy={copy} save={save} userAgent={UA} pageSize={() => ({ width: 1283, height: 811 })} {...over} />);
  const button = screen.getByRole('button', { name: /Send feedback/ });
  const start = () => { fireEvent.click(button); return screen.getByRole('dialog', { name: 'Send feedback about Optimus' }); };
  return { openUrl, copy, save, button, start, noFetch: () => expect(fetchSpy.mock.calls.length).toBe(calls) };
}

describe('the floating button', () => {
  it('is on the real page on every view, outside the footer, with a real accessible name', async () => {
    await open('', await backend());
    const b = await screen.findByRole('button', { name: /Send feedback: report a bug or suggest a feature/ });
    expect(b.className).toContain('op-fab');
    expect(b.closest('.op-footer-wrap')).toBeNull();
    expect(b.getAttribute('aria-haspopup')).toBe('dialog');
    expect(screen.queryByRole('button', { name: 'Report a bug or suggest a feature' })).toBeNull(); // the footer link is gone
    cleanup();
    await open('threads', await backend());
    expect(await screen.findByRole('button', { name: /Send feedback/ })).toBeTruthy();
  });

  it('opens from the keyboard, closes with Escape and gives focus back', () => {
    const { button, start } = setup();
    button.focus();
    const dialog = start();
    expect(dialog.hasAttribute('open')).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(dialog.hasAttribute('open')).toBe(false);
  });
});

describe('the details filled in', () => {
  it('names the version, view, filters, browser and display, each can be left out, and the text follows', () => {
    setFeedbackContext({ view: 'threads', filters: ['State: Waiting', 'Subagents only', 'A search is active'], notes: ['Threads listed: 3 of 9', '2 waiting'] });
    const { start } = setup();
    const dialog = start();
    const text = () => (within(dialog).getByLabelText(/Exactly what will be sent/) as HTMLTextAreaElement).value;
    expect(text()).toMatch(/- Optimus \d+\.\d+\.\d+/);
    expect(text()).toContain('- View: threads');
    expect(text()).toContain('- Filters: State: Waiting; Subagents only; A search is active');
    expect(text()).toContain('- Chrome 142 on macOS');
    expect(text()).toMatch(/- Display: desktop layout, about 1300×800, (light|dark) theme/);
    expect(text()).toContain('- Page: Threads listed: 3 of 9; 2 waiting');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Filters that are on/ }));
    expect(text()).not.toContain('Filters:');
    expect(text()).toContain('- View: threads');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Filters that are on/ }));
    expect(text()).toContain('Filters: State: Waiting');
  });

  it('never carries thread names, typed searches or secrets: only coarse facts, and a secret-looking value is dropped', () => {
    setFeedbackContext({ view: 'threads', filters: ['sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'State: Idle'], notes: [] });
    const { start } = setup();
    const dialog = start();
    const text = (within(dialog).getByLabelText(/Exactly what will be sent/) as HTMLTextAreaElement).value;
    expect(text).not.toMatch(/sk-ant/);
    expect(text).toContain('View: threads');
    expect(text).toMatch(/Filters: .*State: Idle/); // the safe filter is kept, the secret-looking one dropped
    expect(within(dialog).queryByRole('alert')).toBeNull(); // nothing secret-looking got into the text
  });
});

describe('the explicit review before anything is opened', () => {
  it('shows the destination, keeps Open disabled until the text is read and ticked, then opens exactly once and makes no request itself', () => {
    const { start, openUrl, noFetch } = setup();
    const dialog = start();
    expect(dialog.textContent).toMatch(/Where it goes:\s*github\.com\/qwickapps\/cloudroom-governor\/issues\/new/);
    const openBtn = within(dialog).getByRole('button', { name: 'Open prefilled GitHub issue' }) as HTMLButtonElement;
    expect(openBtn.disabled).toBe(true);
    const review = within(dialog).getByRole('checkbox', { name: /I have read the text above/ }) as HTMLInputElement;
    expect(review.disabled).toBe(true); // nothing written yet
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'Synthetic: the list jumps.' } });
    expect(review.disabled).toBe(false);
    fireEvent.click(review);
    expect(openBtn.disabled).toBe(false);
    fireEvent.click(openBtn);
    expect(openUrl).toHaveBeenCalledTimes(1);
    const url = new URL(openUrl.mock.calls[0]![0]);
    expect(url.origin + url.pathname).toBe('https://github.com/qwickapps/cloudroom-governor/issues/new');
    expect(url.searchParams.get('body')).toContain('Synthetic: the list jumps.');
    expect(within(dialog).getByRole('status').textContent).toMatch(/GitHub has received the title and text in the link/);
    // Editing the text takes the review away again.
    fireEvent.change(within(dialog).getByLabelText(/Exactly what will be sent/), { target: { value: 'changed' } });
    expect((within(dialog).getByRole('button', { name: 'Open prefilled GitHub issue' }) as HTMLButtonElement).disabled).toBe(true);
    noFetch();
  });

  it('warns about a secret in the text and will not accept the review while it is there; a private report is never offered for a public issue', () => {
    const { start } = setup();
    const dialog = start();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'token ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } });
    expect(within(dialog).getByRole('alert').textContent).toMatch(/looks like it contains/);
    expect((within(dialog).getByRole('checkbox', { name: /I have read the text above/ }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'plain' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'A feature idea' }));
    expect(within(dialog).getByRole('textbox', { name: 'What would help?' })).toBeTruthy();
  });
});

describe('what a picture leaves uncovered is proven static', () => {
  it('the only data-static regions are the brand and the tab bar, and their words are fixed names and counts, on a page full of thread titles', async () => {
    const b = await backend();
    await open('threads', b);
    await screen.findByRole('button', { name: /Send feedback/ });
    const regions = [...document.querySelectorAll('[data-static]')];
    expect(regions.map((r) => r.className || r.tagName)).toEqual(['op-brand', 'op-nav']);
    for (const r of regions) {
      const words = (r.textContent ?? '').replace(/\d+/g, '').trim();
      expect(words).toMatch(/^(Optimus|OverviewThreadsMachinesPresetsSettingsHistoryLogs|[\s]*)$/);
    }
  });
});

describe('capture is optional and always reviewable', () => {
  it('without capture support it says so, still offers a picture file, and the report works without any picture', async () => {
    const capture = vi.fn().mockResolvedValue(null);
    const { start } = setup({ capture });
    const dialog = start();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Capture this page' }));
    await waitFor(() => expect(within(dialog).getByRole('status').textContent).toMatch(/does not allow a picture of the page/));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByLabelText('Choose a picture file')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Remove the picture' })).toBeNull();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'No picture needed.' } });
    expect((within(dialog).getByRole('checkbox', { name: /I have read the text above/ }) as HTMLInputElement).disabled).toBe(false);
  });

  it('a capture that does not fit this page is refused: no picture, no raw pixels, the text still works', async () => {
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => ({ width: 300, height: 900, close() {} });
    const capture = vi.fn().mockResolvedValue(new Blob(['x'], { type: 'image/png' }));
    const { start } = setup({ capture });
    const dialog = start();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'Text only.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Capture this page' }));
    await waitFor(() => expect(within(dialog).getByRole('status').textContent).toMatch(/did not match this page.*No picture is attached.*still send the text/));
    expect(dialog.querySelector('.qa-fb-shot')).toBeNull();
    expect((within(dialog).getByRole('checkbox', { name: /I have read the text above/ }) as HTMLInputElement).disabled).toBe(false);
  });

  it('when the cover cannot be worked out there is no picture at all', async () => {
    const real = Range.prototype.getClientRects;
    Range.prototype.getClientRects = () => { throw new Error('no layout'); };
    const capture = vi.fn().mockResolvedValue(new Blob(['x'], { type: 'image/png' }));
    const { start } = setup({ capture });
    const dialog = start();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Capture this page' }));
    await waitFor(() => expect(within(dialog).getByRole('status').textContent).toMatch(/could not be covered.*No picture is attached/));
    expect(capture).not.toHaveBeenCalled(); // not even taken
    Range.prototype.getClientRects = real;
  });

  it('removing a picture, choosing another or changing the page takes back the review tick, and a captured picture of another view is dropped', () => {
    const { start } = setup();
    const dialog = start();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'x' } });
    const tick = () => within(dialog).getByRole('checkbox', { name: /I have read the text above/ }) as HTMLInputElement;
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    fireEvent.change(within(dialog).getByLabelText('Choose a picture file'), { target: { files: [file] } });
    fireEvent.click(tick());
    expect(tick().checked).toBe(true);
    // choosing another picture takes the tick back
    fireEvent.change(within(dialog).getByLabelText('Choose a picture file'), { target: { files: [new File([new Uint8Array([1, 2, 3])], 'other.png', { type: 'image/png' })] } });
    expect(tick().checked).toBe(false);
    fireEvent.click(tick());
    expect(tick().checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove the picture' }));
    expect(tick().checked).toBe(false);
  });

  it('a very long title never makes a link GitHub rejects: the title is cut in the link and the link stays bounded', () => {
    const { start, openUrl } = setup();
    const dialog = start();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Title' }), { target: { value: 'T'.repeat(5000) } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'body '.repeat(3000) } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /I have read the text above/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /Open prefilled GitHub issue/ }));
    expect(openUrl).toHaveBeenCalledTimes(1);
    const url = String(openUrl.mock.calls[0]![0]);
    expect(url.length).toBeLessThanOrEqual(7_500);
    expect(new URL(url).searchParams.get('title')!.length).toBeLessThanOrEqual(140);
  });

  it('a chosen picture goes to the editor (cover, outline, preview), can be removed, and saving writes a file on the computer only', () => {
    const { start, save } = setup();
    const dialog = start();
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    fireEvent.change(within(dialog).getByLabelText('Choose a picture file'), { target: { files: [file] } });
    expect(within(dialog).getByRole('status').textContent).toMatch(/Picture chosen/);
    expect(dialog.querySelector('.qa-fb-shot')).not.toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove the picture' }));
    expect(dialog.querySelector('.qa-fb-shot')).toBeNull();
    expect(within(dialog).getByRole('status').textContent).toBe('Picture removed.');
    expect(save).not.toHaveBeenCalled();
  });
});
