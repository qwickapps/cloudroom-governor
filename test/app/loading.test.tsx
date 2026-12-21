// @vitest-environment jsdom
// The loading placeholder every page shows first: axe (WCAG A/AA) must pass on it. aria-label is
// not allowed on an element with no role (axe aria-prohibited-attr).
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Loading } from '../../src/ui/shared.js';

afterEach(cleanup);

describe('Loading', () => {
  it('is announced as status and passes axe', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const axe = (await import('axe-core')).default;
    const { container } = render(<Loading lines={3} />);
    const status = container.querySelector('[aria-busy="true"]')!;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-label')).toBe('Loading');
    const r = await axe.run(container, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });
});
