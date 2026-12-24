// The release is consistent: the version in package.json, src/version.ts, changelog.json and CHANGELOG.md agree, and the app's copy of the changelog is the file.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error TS7016: the release check is plain JavaScript with no declarations
import { checkRelease } from '../../scripts/vendor-shared-plugin/release-check.js';
import { CHANGELOG } from '../../src/changelog.js';
import { parseChangelog } from '../../src/vendor/shared-plugin/whats-new/changelog.js';
import { RELEASE } from '../../src/release.js';
import { VERSION } from '../../src/version.js';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json')) as { version: string };
const lock = JSON.parse(read('package-lock.json')) as { version: string; packages: Record<string, { version?: string }> };
const json = JSON.parse(read('changelog.json')) as unknown;

describe('the release', () => {
  it('names one version everywhere', () => {
    expect(VERSION).toBe(pkg.version);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages['']?.version).toBe(pkg.version);
    expect(RELEASE.version).toBe(pkg.version);
  });
  it('is consistent with changelog.json and CHANGELOG.md, as the release check reads them', () => {
    expect(checkRelease({ packageVersion: pkg.version, pluginId: 'usage-governor', changelogJson: json, markdown: read('CHANGELOG.md'), tags: [], ignoreBefore: '1.0.0' })).toEqual([]);
  });
  it('shows the app the same changelog the file holds, and it parses', () => {
    expect(CHANGELOG).toEqual(json);
    expect(parseChangelog(json).errors).toEqual([]);
    expect(RELEASE.changelog.entries[0]?.version).toBe(pkg.version);
  });
  it('says only what shipped, and the privacy-relevant facts about sending', () => {
    // The 1.1.0 entry, found by version: a newer release above it must not break what it says.
    const notes = JSON.stringify(RELEASE.changelog.entries.find((e) => e.version === '1.1.0'));
    expect(notes).toMatch(/sends the title and text to GitHub in the link/);
    expect(notes).toMatch(/Copy and Download send nothing/);
    expect(notes).toMatch(/copy and download only/);
  });
});
