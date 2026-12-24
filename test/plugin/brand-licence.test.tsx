// @vitest-environment jsdom
// #33: Optimus is licensed under PolyForm Shield 1.0.0, as QwickApps's public packages are
// (qwickapps/cms 4d8117b LICENSE, qwickapps/react-framework 56f6683 LICENSE and
// LICENSE-POLYFORM-SHIELD.txt, qwickapps/server ffcb5a6 package.json). package.json, both LICENSE
// files, the in-app Terms, README, CHANGELOG and docs must agree, with no "proprietary" or "all
// rights reserved" statement left to contradict it. The company is drawn with the genuine
// QwickApps icon (qwickapps/react-framework 52f3fde src/assets/qwick-icon.svg) on explicit tiles
// whose contrast holds in both themes; the plugin keeps the Optimus icon.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BrandFooter } from '../../src/ui/brand/Brand.js';
import { QWICK_ICON } from '../../src/ui/brand/qwick-icon.js';
import { termsText } from '../../src/ui/brand/legal.js';
import { licenceNoteProblem } from '../changelog-sections.js';
import { OPTIMUS, OPTIMUS_LEGAL } from '../../src/ui/product.js';

afterEach(() => cleanup());

const root = join(import.meta.dirname, '..', '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json')) as Record<string, unknown> & { room: { branding: { icon: string; experimental_icons?: Record<string, string> } } };

/** The PolyForm Shield License 1.0.0 as polyformproject/polyform-licenses publishes it (tag 1.0.0, PolyForm-Shield-1.0.0.md). */
const CANONICAL = { length: 5748, sha256: '56328093d57c87dcf2811ddcc824caf2723a07ffc332e6fbe4f9f108a2893a91' };

describe('licence (#33)', () => {
  it('package.json names the licence, the author, the repository and its issues, and stays private', () => {
    expect(pkg.license).toBe('PolyForm-Shield-1.0.0');
    expect(pkg.author).toBe('QwickApps <legal@qwickapps.com>');
    expect(pkg.homepage).toBe('https://github.com/qwickapps/cloudroom-governor#readme');
    expect(pkg.repository).toEqual({ type: 'git', url: 'https://github.com/qwickapps/cloudroom-governor.git' });
    expect(pkg.bugs).toEqual({ url: 'https://github.com/qwickapps/cloudroom-governor/issues' });
    expect(pkg.private).toBe(true);
  });

  it('ships the unmodified PolyForm Shield License 1.0.0, then a Required Notice line', () => {
    const full = read('LICENSE-POLYFORM-SHIELD.txt');
    const head = full.slice(0, CANONICAL.length);
    expect(createHash('sha256').update(head).digest('hex')).toBe(CANONICAL.sha256);
    const rest = full.slice(CANONICAL.length).trim().split('\n').filter(Boolean);
    expect(rest).toEqual(['Required Notice: Copyright 2026 Raajkumar Enterprises, LLC, doing business as QwickApps (https://qwickapps.com)']);
    // The sections the real licence has and an earlier copy of another text lacked.
    for (const h of ['Distribution License', 'Changes and New Works License', 'Noncompete', 'Competition', 'Violations']) expect(head).toContain('## ' + h);
  });

  it('keeps the notes written for Optimus apart from the licence text and says they are not the licence', () => {
    const notes = read('LICENSE-NOTES.md');
    expect(notes).toMatch(/not part of the PolyForm Shield License/);
    expect(notes).toMatch(/Optimus/);
    expect(notes).toMatch(/interpretation notes/i);
  });

  it('LICENSE sums it up, names Optimus and the company, and points to the full text', () => {
    const l = read('LICENSE');
    expect(l).toMatch(/Optimus/);
    expect(l).toMatch(/PolyForm Shield License 1\.0\.0/);
    expect(l).toMatch(/LICENSE-POLYFORM-SHIELD\.txt/);
    expect(l).toMatch(/Raajkumar Enterprises, LLC, doing business as QwickApps/);
    expect(l).toMatch(/legal@qwickapps\.com/);
  });

  it('the in-app Terms grant the same licence', () => {
    const t = termsText(OPTIMUS_LEGAL);
    expect(t).toMatch(/PolyForm Shield License 1\.0\.0/);
    expect(t).toMatch(/PolyForm-Shield-1\.0\.0/);
    expect(t).not.toMatch(/closed source|proprietary/i);
  });

  it('nothing still calls it proprietary, closed source or all rights reserved', () => {
    // CHANGELOG keeps its history (earlier builds did ship under a private licence) and says what changed.
    expect(licenceNoteProblem(read('CHANGELOG.md'))).toBeNull(); // found by release, so newer entries above it are fine
    const files = ['LICENSE', 'LICENSE-POLYFORM-SHIELD.txt', 'README.md', 'PLUGIN_OVERVIEW.md', '.npmignore', 'src/ui/brand/legal.ts', 'src/ui/brand/brand-info.ts', ...readdirSync(join(root, 'docs')).map((f) => `docs/${f}`)];
    for (const f of files) if (existsSync(join(root, f))) expect(read(f), f).not.toMatch(/proprietary|all rights reserved|closed source|private licence/i);
  });
});

describe('QwickApps icon (#33)', () => {
  const tiles = [
    ['assets/qwickapps-icon.svg', QWICK_ICON.tile.light],
    ['assets/qwickapps-icon-dark.svg', QWICK_ICON.tile.dark],
  ] as const;

  it('is the genuine icon: the two paths and colours of react-framework 52f3fde, on an explicit tile', () => {
    expect(QWICK_ICON.paths.map((p) => p.fill)).toEqual(['#FE6D0F', '#03BBCA']);
    for (const [file, tile] of tiles) {
      const svg = read(file);
      expect(svg.trimStart().startsWith('<svg')).toBe(true);
      expect(svg).not.toMatch(/var\(--|<script|<foreignObject|\son[a-z]+=|javascript:/i);
      expect(svg).toContain(`fill="${tile}"`);
      for (const p of QWICK_ICON.paths) expect(svg).toContain(`<path fill="${p.fill}" d="${p.d}" />`);
    }
  });

  it('both brand colours keep 3:1 against the tile in both themes', () => {
    const lum = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    for (const [, tile] of tiles) for (const p of QWICK_ICON.paths) expect(ratio(p.fill, tile)).toBeGreaterThanOrEqual(3);
  });

  it('is declared for the company; the plugin keeps the Optimus icon', () => {
    expect(pkg.room.branding.icon).toBe('./assets/icon.svg');
    expect(pkg.room.branding.experimental_icons).toEqual({ qwickapps: './assets/qwickapps-icon.svg' });
  });

  it('marks the company in the footer, with its name for screen readers', () => {
    render(<BrandFooter product={OPTIMUS} onLegal={() => undefined} />);
    const footer = screen.getByRole('contentinfo', { name: 'About Optimus' });
    expect(within(footer).getByRole('img', { name: 'QwickApps' })).toBeTruthy();
  });
});
