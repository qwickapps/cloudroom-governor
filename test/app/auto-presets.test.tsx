// @vitest-environment jsdom
// The Auto presets section of the Presets page: mode, why each lane is there and where it sits, local outcome counts
// (never from completion alone), the catalog reads, and an edit that is previewed first. Sanitized: made-up models.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { recordCatalog } from '../../src/core/presets.js';
import { backend, open } from './backend.js';

afterEach(() => cleanup());

describe('Presets: auto presets', () => {
  it('shows the mode, why each lane is there, the counts behind its place and what is unknown', async () => {
    const b = await backend();
    await open('presets', b);
    const smart = await screen.findByTestId('auto-smart');
    expect(smart.textContent).toMatch(/Smart\s*Auto/);
    expect(within(smart).getAllByText(/turns finished \(shown, never scored\)/).length).toBeGreaterThan(0);
    expect(smart.textContent).toMatch(/Not enough signals yet \(0 of 8 needed, from at least 3 different threads\): the configured order is kept/);
    expect(smart.textContent).toMatch(/Longest run of completed turns on one thread: none seen yet/);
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

  it('shows a large catalog graded with its basis, filters and sorts it, keeps discovery apart from routing, and takes a correction', async () => {
    const b = await backend({
      seed: (db) => {
        const models = [];
        for (let i = 0; i < 300; i++) models.push({ model: `vendor/family${i % 30}-v${1 + Math.floor(i / 30)}${i % 2 ? '-70b' : ''}`, contextWindow: [4_096, 128_000, 1_000_000][i % 3]!, parameters: i % 2 ? '70B' : null });
        recordCatalog(db, 'hub', models, Date.now());
        recordCatalog(db, 'claude-code', [{ model: 'claude-opus-5-5', contextWindow: 1_000_000 }, { model: 'claude-sonnet-5-6', contextWindow: 200_000 }, { model: 'claude-haiku-5-5', contextWindow: 200_000 }], Date.now());
      },
    });
    await open('presets', b);
    const counts = await screen.findByLabelText('Grade counts');
    expect(counts.textContent).toMatch(/303 models: \d+ Super Smart · \d+ Smart · \d+ Average · \d+ Lightweight · 150 ungraded/);
    const filter = screen.getByRole('form', { name: 'Filter models' });
    fireEvent.change(within(filter).getByLabelText('Grade'), { target: { value: 'ungraded' } });
    await waitFor(() => expect(screen.getByLabelText('Graded models').textContent).toMatch(/Ungraded/));
    const list = screen.getByLabelText('Graded models');
    expect(list.textContent).toMatch(/Basis: no model of the same family is listed on your four grade presets; the catalog advertises no size/);
    expect(list.textContent).toMatch(/Discovered only: never routed to/);
    expect(screen.getByText(/1 to 25 of 150/)).toBeTruthy();
    fireEvent.change(within(filter).getByLabelText('Context'), { target: { value: '1000000' } });
    await waitFor(() => expect(screen.getByLabelText('Graded models').textContent).toMatch(/Context 1000k/));
    fireEvent.change(within(filter).getByLabelText('Grade'), { target: { value: '' } });
    fireEvent.change(within(filter).getByLabelText('Context'), { target: { value: '0' } });
    fireEvent.change(within(filter).getByLabelText('Search'), { target: { value: 'claude-sonnet' } });
    await waitFor(() => expect(screen.getByLabelText('Graded models').textContent).toMatch(/claude-sonnet-5-6.*Smart.*Used by Smart/s));
    expect(screen.getByLabelText('Graded models').textContent).toMatch(/same family as claude-sonnet-5-5, which your Smart preset lists/);
    // A correction by the operator.
    fireEvent.change(within(filter).getByLabelText('Search'), { target: { value: 'family3-v2' } });
    const pick = await screen.findAllByLabelText(/Correct the grade of vendor\/family3-v2/);
    fireEvent.change(pick[0]!, { target: { value: 'average' } });
    await waitFor(() => expect(screen.getAllByRole('status').some((n) => /Saved the grade of vendor\/family3-v2/.test(n.textContent ?? ''))).toBe(true));
    await waitFor(() => expect(screen.getByLabelText('Graded models').textContent).toMatch(/Average.*Basis: set by you/s));
  });
});
