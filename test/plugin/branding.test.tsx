// @vitest-environment jsdom
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BrandFooter, ProductHeader } from '../../src/ui/brand/Brand.js';
import { brandLinks, copyright, QWICKAPPS } from '../../src/ui/brand/brand-info.js';
import { OPTIMUS, OptimusMark } from '../../src/ui/product.js';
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

  it('has a draft marketplace entry that matches the package', () => {
    const m = JSON.parse(read('docs/marketplace/marketplace.json')) as {
      plugins: { id: string; displayName: string; description: string; category: string; screenshots: string[] }[];
    };
    const e = m.plugins[0]!;
    expect(e.id).toBe(pkg.name.replace(/^room-plugin-/, ''));
    expect(e.displayName).toBe(pkg.room.name);
    expect(e.description).toBe(pkg.room.description);
    expect(e.category).toBe(pkg.roomMarketplace.category);
    expect(e.screenshots.every((s) => /^https:\/\/\S+\.(png|jpe?g|webp)$/.test(s))).toBe(true);
  });
});

describe('brand components', () => {
  it('footer shows the version, the copyright and the QwickApps links', () => {
    render(<BrandFooter product={OPTIMUS} />);
    const footer = screen.getByRole('contentinfo', { name: 'About Optimus' });
    expect(footer.textContent).toContain(`v${pkg.version}`);
    expect(footer.textContent).toContain(copyright());
    expect(footer.textContent).toContain(OPTIMUS.tagline);
    const links = screen.getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual(expect.arrayContaining(['Terms', 'Privacy', 'Support', 'Source', 'qwickapps.com']));
    for (const l of links) {
      expect(l.getAttribute('href')).toMatch(/^https:\/\//);
      expect(l.getAttribute('target')).toBe('_blank');
      expect(l.getAttribute('rel')).toContain('noopener');
    }
  });

  it('links in order, and leaves out Source when there is none', () => {
    expect(brandLinks({ ...OPTIMUS, repository: undefined }).map((l) => l.label)).toEqual(['Terms', 'Privacy', 'Support', 'qwickapps.com']);
    expect(copyright(2031)).toBe(`© 2031 ${QWICKAPPS.name} · ${QWICKAPPS.legalName}`);
  });

  it('product header names the product, its version and maker', () => {
    render(<ProductHeader product={OPTIMUS} mark={<OptimusMark label="Optimus logo" />} />);
    expect(screen.getByRole('img', { name: 'Optimus logo' })).toBeTruthy();
    expect(screen.getByText(`v${pkg.version}`)).toBeTruthy();
    expect(screen.getByText('by QwickApps')).toBeTruthy();
  });
});
