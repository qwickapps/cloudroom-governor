// @vitest-environment jsdom
// Footer fixes ported from cloudroom-roster: the "Made by" line must read "AI-first ..." (not
// "aI-first ..."), and every footer/legal link and button must have a 44px minimum hit area.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BrandFooter, lowerFirst } from '../../src/ui/brand/Brand.js';
import { QWICKAPPS } from '../../src/ui/brand/brand-info.js';
import { OPTIMUS } from '../../src/ui/product.js';

afterEach(() => cleanup());

const css = readFileSync(join(import.meta.dirname, '..', '..', 'src/ui/brand/brand.css'), 'utf8');

describe('footer tagline case', () => {
  it('keeps a leading acronym intact and lowers an ordinary leading capital', () => {
    expect(lowerFirst('AI-first software')).toBe('AI-first software');
    expect(lowerFirst('Software for teams')).toBe('software for teams');
    expect(lowerFirst('')).toBe('');
  });

  it('renders "AI-first" in the Made by line, never "aI-first"', () => {
    render(<BrandFooter product={OPTIMUS} onLegal={() => undefined} />);
    const made = screen.getByText(new RegExp(`Made by ${QWICKAPPS.name}`));
    expect(made.textContent).toContain('AI-first');
    expect(made.textContent).not.toContain('aI-first');
  });
});

describe('44px touch targets', () => {
  const rule = css.match(/\.qa-footer a,\s*\.qa-footer \.qa-link-btn,[^{]*\{[^}]*\}/)?.[0] ?? '';
  it('gives footer links, link buttons and legal links a 44px minimum size', () => {
    expect(rule).toContain('.qa-footer a');
    expect(rule).toContain('.qa-footer .qa-link-btn');
    expect(rule).toContain('.qa-legal a');
    expect(rule).toContain('.qa-legal-back');
    expect(rule).toContain('.qa-legal-foot .qa-link-btn');
    expect(rule).toMatch(/min-height:\s*44px/);
    expect(rule).toMatch(/min-width:\s*44px/);
  });
});
