// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CHANGELOG } from '../../src/changelog.js';
import { VERSION } from '../../src/version.js';
import { WhatsNew } from '../../src/vendor/shared-plugin/whats-new/WhatsNew.js';

afterEach(cleanup);

it('shows the version once in the card, retains its date, and keeps history versions', () => {
  const saved = new Map<string, string>();
  const { container } = render(<WhatsNew pluginId="usage-governor" pluginName="Optimus" version="1.2.6" changelogUrl="https://github.com/qwickapps/cloudroom-governor/blob/main/CHANGELOG.md" storage={{ get: (key) => saved.get(key) ?? null, set: (key, value) => { saved.set(key, value); } }} changelog={{ plugin: 'usage-governor', entries: [
    { version: '1.2.6', date: '2026-12-27', highlights: [{ kind: 'fixed', title: 'Latest fix', body: 'Installed details' }] },
    { version: '1.2.5', date: '2026-12-26', highlights: [{ kind: 'new', title: 'Earlier feature', body: 'Older long details' }] },
  ] }} />);
  const card = screen.getByRole('region', { name: /what.s new in Optimus 1.2.6/i });
  expect(card.textContent?.match(/1\.2\.6/g)).toHaveLength(1);
  expect(within(card).getByText('2026-12-27', { exact: false })).toBeTruthy();
  expect(container.querySelector('.qa-wn-date')?.textContent).toBe('2026-12-27');
  fireEvent.click(screen.getByRole('button', { name: /and earlier versions/i }));
  const history = screen.getByRole('region', { name: 'Optimus release history' });
  expect(within(card).getByText('Installed details')).toBeTruthy();
  expect(within(history).queryByText('Older long details')).toBeNull();
  expect(within(history).queryByText('New', { exact: true })).toBeNull();
  expect(within(history).getAllByRole('link')).toHaveLength(1);
  expect(within(history).getByRole('link').getAttribute('href')).toBe('https://github.com/qwickapps/cloudroom-governor/blob/main/CHANGELOG.md');
  expect(within(history).queryByRole('heading', { name: /1\.2\.6/ })).toBeNull();
  expect(screen.getAllByText('Latest fix')).toHaveLength(1);
  expect(within(history).getByRole('heading', { name: /1\.2\.5.*2026-12-26/ })).toBeTruthy();
  fireEvent.click(within(card).getByRole('button', { name: 'Hide on this browser' }));
  expect(screen.queryByRole('region', { name: /what.s new in Optimus 1.2.6/i })).toBeNull();
  expect(within(history).getByRole('heading', { name: /1\.2\.6.*installed.*2026-12-27/ })).toBeTruthy();
  expect(screen.getAllByText('Latest fix')).toHaveLength(1);
  expect(within(history).getByText('Installed details')).toBeTruthy();
  expect(within(history).queryByText('Older long details')).toBeNull();
});

it('renders actual release history for the 390px browser layout check', () => {
  const { container } = render(<WhatsNew pluginId="usage-governor" pluginName="Optimus" version={VERSION} changelog={CHANGELOG} storage={{ get: () => 'dismissed', set: () => undefined }} changelogUrl="https://github.com/qwickapps/cloudroom-governor/blob/main/CHANGELOG.md" />);
  fireEvent.click(screen.getByRole('button', { name: /and earlier versions/i }));
  expect(container.querySelectorAll('.qa-wn-history > a')).toHaveLength(1);
  if (process.env.WHATS_NEW_SNAPSHOT) {
    const css = ['app.css', 'src/vendor/shared-plugin/whats-new/whats-new.css'].map(p => readFileSync(resolve(p), 'utf8')).join('\n');
    writeFileSync(process.env.WHATS_NEW_SNAPSHOT, `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body style="margin:0;padding:16px;font:16px Arial,sans-serif">${container.innerHTML}</body></html>`);
  }
});
