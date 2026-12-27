// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { WhatsNew } from '../../src/vendor/shared-plugin/whats-new/WhatsNew.js';

afterEach(cleanup);

it('shows the version once in the card, retains its date, and keeps history versions', () => {
  const saved = new Map<string, string>();
  const { container } = render(<WhatsNew pluginId="usage-governor" pluginName="Optimus" version="1.2.6" storage={{ get: (key) => saved.get(key) ?? null, set: (key, value) => { saved.set(key, value); } }} changelog={{ plugin: 'usage-governor', entries: [
    { version: '1.2.6', date: '2026-12-27', highlights: [{ kind: 'fixed', title: 'Latest fix' }] },
    { version: '1.2.5', date: '2026-12-26', highlights: [{ kind: 'new', title: 'Earlier feature' }] },
  ] }} />);
  const card = screen.getByRole('region', { name: /what.s new in Optimus 1.2.6/i });
  expect(card.textContent?.match(/1\.2\.6/g)).toHaveLength(1);
  expect(within(card).getByText('2026-12-27', { exact: false })).toBeTruthy();
  expect(container.querySelector('.qa-wn-date')?.textContent).toBe('2026-12-27');
  fireEvent.click(screen.getByRole('button', { name: /and earlier versions/i }));
  const history = screen.getByRole('region', { name: 'Optimus release history' });
  expect(within(history).queryByRole('heading', { name: /1\.2\.6/ })).toBeNull();
  expect(screen.getAllByText('Latest fix')).toHaveLength(1);
  expect(within(history).getByRole('heading', { name: /1\.2\.5.*2026-12-26/ })).toBeTruthy();
  fireEvent.click(within(card).getByRole('button', { name: 'Hide on this browser' }));
  expect(screen.queryByRole('region', { name: /what.s new in Optimus 1.2.6/i })).toBeNull();
  expect(within(history).getByRole('heading', { name: /1\.2\.6.*installed.*2026-12-27/ })).toBeTruthy();
  expect(screen.getAllByText('Latest fix')).toHaveLength(1);
});
