// @vitest-environment jsdom
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BrandFooter, ProductHeader } from '../../src/ui/brand/Brand.js';
import { brandLinks, copyright, QWICKAPPS } from '../../src/ui/brand/brand-info.js';
import { OPTIMUS, OPTIMUS_LEGAL, OptimusMark } from '../../src/ui/product.js';
import { LegalPage, legalText } from '../../src/ui/brand/LegalPage.js';
import { VERSION } from '../../src/version.js';

afterEach(() => cleanup());

const root = join(import.meta.dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  version: string;
  name: string;
  room: { name: string; description: string; branding: { icon: string; logo: { light: string; dark?: string } } };
  roomMarketplace: { category: string };
};
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// The categories Cloudroom's store knows (domain/plugin-catalog-category.ts).
const CATEGORIES = [
  'themes-and-appearance',
  'thread-management',
  'thread-content',
  'memory-and-context',
  'security',
  'agents-and-providers',
  'environments',
  'token-usage-and-limits',
  'notifications',
  'code-and-reviews',
  'file-viewers-and-editors',
  'cloud-and-remote',
  'command-line',
  'utilities',
  'plugin-development',
  'tasks-and-workflows',
];

function assertSafeSvg(rel: string) {
  const svg = read(rel);
  expect(svg.trimStart().startsWith('<svg'), `${rel} starts with <svg>`).toBe(true);
  expect(svg).not.toMatch(/<script|<foreignObject|\son[a-z]+=|javascript:|<!DOCTYPE|<\?/i);
  // Only same-document references.
  for (const m of svg.matchAll(/href="([^"]*)"/g)) expect(m[1]!.startsWith('#')).toBe(true);
}

describe('store listing and branding', () => {
  it('shows the version that package.json declares', () => {
    expect(VERSION).toBe(pkg.version);
    expect(OPTIMUS.version).toBe(pkg.version);
  });

  it('declares icon and logos that exist and carry no script', () => {
    const { icon, logo } = pkg.room.branding;
    for (const rel of [icon, logo.light, logo.dark!]) {
      expect(rel.startsWith('./')).toBe(true);
      expect(existsSync(join(root, rel))).toBe(true);
      assertSafeSvg(rel);
    }
    expect(existsSync(join(root, 'assets/banner.png'))).toBe(true);
  });

  it('keeps the store texts inside Cloudroom limits', () => {
    expect(pkg.name.startsWith('room-plugin-')).toBe(true);
    expect(pkg.room.description.length).toBeLessThanOrEqual(140);
    expect(CATEGORIES).toContain(pkg.roomMarketplace.category);
    const overview = read('PLUGIN_OVERVIEW.md');
    expect(overview.length).toBeLessThanOrEqual(4000);
    expect(overview.startsWith('#')).toBe(false);
    // No raw HTML, images or tables outside inline code.
    expect(overview.replace(/`[^`]*`/g, '')).not.toMatch(/<[a-z!]|!\[|^\|/im);
    for (const m of overview.matchAll(/\b(\w+):\/\/\S+/g)) expect(m[1]).toBe('https');
  });

  it('ships closed source under a private licence, with no link to the code', () => {
    const raw = pkg as unknown as Record<string, unknown>;
    expect(raw.license).toBe('SEE LICENSE IN LICENSE');
    expect(raw.repository).toBeUndefined();
    expect(raw.bugs).toBeUndefined();
    expect(String(raw.homepage)).toBe('https://qwickapps.com');
    expect(read('LICENSE')).toMatch(/All rights reserved/);
    expect(read('PLUGIN_OVERVIEW.md')).not.toMatch(/github/i);
    // Tests, docs and build scripts stay out of the published package.
    const ignored = read('.npmignore').split('\n');
    for (const dir of ['test/', 'docs/', 'scripts/', '.github/']) expect(ignored).toContain(dir);
  });
});

describe('brand components', () => {
  it('footer shows the version and copyright, opens terms and privacy inside the plugin, and links out only to QwickApps', () => {
    const opened: string[] = [];
    render(<BrandFooter product={OPTIMUS} onLegal={(d) => opened.push(d)} />);
    const footer = screen.getByRole('contentinfo', { name: 'About Optimus' });
    expect(footer.textContent).toContain(`v${pkg.version}`);
    expect(footer.textContent).toContain(copyright());
    expect(footer.textContent).toContain(OPTIMUS.tagline);
    fireEvent.click(screen.getByRole('button', { name: 'Terms' }));
    fireEvent.click(screen.getByRole('button', { name: 'Privacy' }));
    expect(opened).toEqual(['terms', 'privacy']);
    const links = screen.getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual(expect.arrayContaining(['Contact', 'qwickapps.com']));
    for (const l of links) {
      expect(l.getAttribute('href')).toMatch(/^https:\/\/qwickapps\.com/);
      expect(l.getAttribute('target')).toBe('_blank');
      expect(l.getAttribute('rel')).toContain('noopener');
    }
  });

  it('links out to contact and qwickapps.com only, never to source code or a missing page', () => {
    expect(brandLinks().map((l) => l.href)).toEqual(['https://qwickapps.com/pages/contact', 'https://qwickapps.com']);
    expect(brandLinks().some((l) => /github|source|terms|privacy/i.test(l.href + l.label))).toBe(false);
    expect(copyright(2031)).toBe(`© 2031 ${QWICKAPPS.name} · ${QWICKAPPS.legalName}`);
  });

  it("draws the bundled terms and privacy policy, with Optimus's own facts and no blanks", () => {
    for (const doc of ['terms', 'privacy'] as const) {
      const text = legalText(doc, OPTIMUS_LEGAL);
      expect(text).not.toMatch(/\[|undefined|TODO/);
      expect(text).toContain('Optimus');
    }
    expect(legalText('privacy', OPTIMUS_LEGAL)).toContain('Keep history for');
    const back: string[] = [];
    render(<LegalPage doc="privacy" facts={OPTIMUS_LEGAL} onBack={() => back.push('back')} onOther={(d) => back.push(d)} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Optimus Privacy Policy');
    expect(screen.getByRole('heading', { name: 'What leaves your Cloudroom' })).toBeTruthy();
    expect(screen.getAllByRole('listitem').length).toBeGreaterThan(4);
    fireEvent.click(screen.getByRole('button', { name: 'Terms of Use' }));
    fireEvent.click(screen.getByRole('button', { name: /Back to Optimus/ }));
    expect(back).toEqual(['terms', 'back']);
  });

  it('product header names the product, its version and maker', () => {
    render(<ProductHeader product={OPTIMUS} mark={<OptimusMark label="Optimus logo" />} />);
    expect(screen.getByRole('img', { name: 'Optimus logo' })).toBeTruthy();
    expect(screen.getByText(`v${pkg.version}`)).toBeTruthy();
    expect(screen.getByText('by QwickApps')).toBeTruthy();
  });
});
