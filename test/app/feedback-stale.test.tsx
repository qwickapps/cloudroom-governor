// @vitest-environment jsdom
// A picture taken of one view is not a picture of another: when the view or its filters change the captured picture is dropped and the review tick goes with it.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/ui/feedback/capture.js', async (orig) => ({ ...(await orig<typeof import('../../src/ui/feedback/capture.js')>()), prepareShot: async () => new Blob(['covered'], { type: 'image/png' }), coverRects: () => [] }));
const { FloatingFeedback } = await import('../../src/ui/FloatingFeedback.js');
const { setFeedbackContext } = await import('../../src/ui/feedback/context.js');

afterEach(() => cleanup());
beforeEach(() => {
  setFeedbackContext({ view: 'threads', filters: ['State: Idle'], notes: [] });
  URL.createObjectURL = () => 'blob:test';
  URL.revokeObjectURL = () => undefined;
  HTMLDialogElement.prototype.showModal ||= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ||= function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});

describe('a captured picture goes stale', () => {
  it.each([
    ['the view changes', { view: 'history', filters: [], notes: [] }],
    ['a filter changes', { view: 'threads', filters: ['State: Running'], notes: [] }],
  ])('is dropped, with the review tick, when %s; the text is still usable', async (_n, next) => {
    const capture = vi.fn().mockResolvedValue(new Blob(['raw'], { type: 'image/png' }));
    render(<FloatingFeedback capture={capture} pageSize={() => ({ width: 1000, height: 600 })} openUrl={vi.fn()} copy={vi.fn()} save={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Send feedback/ }));
    const dialog = screen.getByRole('dialog', { name: 'Send feedback about Optimus' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'What happened?' }), { target: { value: 'x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Capture this page' }));
    await waitFor(() => expect(dialog.querySelector('.qa-fb-shot')).not.toBeNull(), { timeout: 3000 });
    const tick = () => within(dialog).getByRole('checkbox', { name: /I have read the text above/ }) as HTMLInputElement;
    fireEvent.click(tick());
    expect(tick().checked).toBe(true);
    act(() => setFeedbackContext(next));
    await waitFor(() => expect(dialog.querySelector('.qa-fb-shot')).toBeNull());
    expect(within(dialog).getByRole('status').textContent).toMatch(/page changed, so the picture of it was removed/);
    expect(tick().checked).toBe(false);
    expect(tick().disabled).toBe(false); // text-only still works
  });
});
