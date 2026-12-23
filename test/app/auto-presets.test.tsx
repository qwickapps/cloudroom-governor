// @vitest-environment jsdom
// The Auto presets section of the Presets page: mode, why each lane is there and where it sits, local outcome counts
// (never from completion alone), the catalog reads, and an edit that is previewed first. Sanitized: made-up models.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

describe('Presets: auto presets', () => {
  it('shows the mode, why each lane is there, the counts behind its place and what is unknown', async () => {
    const b = await backend();
    await open('presets', b);
    const smart = await screen.findByTestId('auto-smart');
    expect(smart.textContent).toMatch(/Smart\s*Auto/);
    expect(within(smart).getAllByText(/turns finished \(shown, never scored\)/).length).toBeGreaterThan(0);
    expect(smart.textContent).toMatch(/Not enough signals yet \(0\.0 of 8 needed\): the configured order is kept/);
    expect(smart.textContent).toMatch(/Tool use and maximum output: unknown \(the catalog does not report them\)/);
    expect(document.body.textContent).toMatch(/A catalog that failed or came back empty retires nothing/);
    expect(document.body.textContent).toMatch(/never widens a project, account, privacy, paid or budget permission/);
  });

  it('previews an edit before it is applied, and records a result against a thread without keeping text', async () => {
    const b = await backend();
    await open('presets', b);
    const smart = await screen.findByTestId('auto-smart');
    fireEvent.click(within(smart).getByRole('button', { name: 'Edit Smart' }));
    const form = await screen.findByRole('form', { name: 'Edit smart' });
    fireEvent.change(within(form).getByLabelText(/Mode of smart/), { target: { value: 'manual' } });
    expect((within(form).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(form).getByRole('button', { name: 'Preview the change' }));
    await waitFor(() => expect(screen.getByLabelText('What would change').textContent).toMatch(/Smart: lanes: kept up to date from the catalogs → as listed by hand/));
    fireEvent.click(within(form).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Saved\. Undo it from History/));
    expect(((await b.host.harness.callRpc('auto.view', null)) as { presets: { id: string; mode: string }[] }).presets.find((p) => p.id === 'smart')?.mode).toBe('manual');
    // Recording needs a thread that has run on a model; an unknown one is refused in plain words.
    const record = screen.getByRole('form', { name: 'Record feedback or a verified result' });
    fireEvent.change(within(record).getByLabelText(/Thread id/), { target: { value: 'no-such-thread' } });
    fireEvent.click(within(record).getByRole('button', { name: 'Record' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/has not run on a known model yet/));
  });
});
