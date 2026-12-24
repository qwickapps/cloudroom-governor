// Reading CHANGELOG.md by release, not by position: a newer entry above (an "Unreleased" section or the next version) must never break a
// check about an older release.
export function sectionFor(markdown: string, version: string): string | null {
  const sections = markdown.split(/\n(?=## )/);
  const head = new RegExp(`^## \\[?v?${version.replace(/\./g, '\\.')}\\]?(\\s|$)`);
  return sections.find((s) => head.test(s)) ?? null;
}

/** The release that put the real PolyForm Shield 1.0.0 text in place and says so in its notes. */
export const LICENCE_RELEASE = '1.0.1';

/** What is wrong with the changelog's note about the licence, or null. */
export function licenceNoteProblem(markdown: string): string | null {
  const s = sectionFor(markdown, LICENCE_RELEASE);
  if (s === null) return `CHANGELOG.md has no section for ${LICENCE_RELEASE}, the release that corrected the licence`;
  if (!/PolyForm Shield 1\.0\.0/.test(s)) return `the ${LICENCE_RELEASE} section of CHANGELOG.md does not say which licence it ships (PolyForm Shield 1.0.0)`;
  return null;
}
