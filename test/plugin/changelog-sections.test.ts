import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LICENCE_RELEASE, licenceNoteProblem, sectionFor } from '../changelog-sections.js';

const real = readFileSync(join(import.meta.dirname, '..', '..', 'CHANGELOG.md'), 'utf8');
const base = `# Changelog\n\n## 1.0.1\n\n- **Licence corrected.** The file is now the unmodified PolyForm Shield 1.0.0 text.\n\n## 1.0.0\n\n- First release.\n`;

describe('the changelog is read by release, not by position', () => {
  it('finds a section by its version, with or without brackets or a v', () => {
    expect(sectionFor(base, '1.0.0')).toMatch(/First release/);
    expect(sectionFor('## [1.2.3] - 2026-01-01\n- x\n', '1.2.3')).toMatch(/- x/);
    expect(sectionFor('## v2.0.0\n- y\n', '2.0.0')).toMatch(/- y/);
    expect(sectionFor(base, '1.0')).toBeNull(); // not a prefix match
    expect(sectionFor(base, '9.9.9')).toBeNull();
  });

  it('PASSES with a new entry above the licence release: an Unreleased section, or the next version', () => {
    expect(licenceNoteProblem(base)).toBeNull();
    expect(licenceNoteProblem(`# Changelog\n\n## Unreleased\n\n- A new thing.\n\n${base.replace('# Changelog\n\n', '')}`)).toBeNull();
    expect(licenceNoteProblem(`# Changelog\n\n## 1.1.0\n\n- Another thing, no licence words.\n\n## Unreleased\n\n- And one more.\n\n${base.replace('# Changelog\n\n', '')}`)).toBeNull();
  });

  it('FAILS when the required licence note is missing from the release, and names the release', () => {
    const noNote = base.replace('The file is now the unmodified PolyForm Shield 1.0.0 text.', 'Some other change.');
    expect(licenceNoteProblem(noNote)).toMatch(new RegExp(`the ${LICENCE_RELEASE.replace(/\./g, '\\.')} section of CHANGELOG\\.md does not say which licence`));
    // A newer entry that mentions the licence does not stand in for the release's own note.
    expect(licenceNoteProblem(`# Changelog\n\n## 1.1.0\n\n- Mentions PolyForm Shield 1.0.0 here.\n\n${noNote.replace('# Changelog\n\n', '')}`)).not.toBeNull();
  });

  it('FAILS when the release has no section at all', () => {
    expect(licenceNoteProblem('# Changelog\n\n## 1.0.0\n\n- First release.\n')).toMatch(/has no section for 1\.0\.1/);
  });

  it('the real CHANGELOG.md passes, with a newer release above the licence one', () => {
    expect(licenceNoteProblem(real)).toBeNull();
    expect(real.split('\n## ')[1]).toMatch(/^1\.1\.1/);
    expect(sectionFor(real, '1.0.1')).toMatch(/PolyForm Shield 1\.0\.0/);
  });
});
