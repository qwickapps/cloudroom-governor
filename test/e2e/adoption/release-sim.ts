// Preview only: the real release, or (?simulate=1) a pretend next version, so the upgrade can be seen. The pretend entry is not in changelog.json.
import { RELEASE as REAL } from '../../../src/release.js';

const simulate = new URLSearchParams(location.search).has('simulate');
export const RELEASE = simulate
  ? {
      ...REAL,
      version: '1.2.0',
      changelog: {
        ...REAL.changelog,
        entries: [{ version: '1.2.0', date: '2027-01-15', highlights: [{ kind: 'changed' as const, title: 'Simulated upgrade (preview only)', body: 'This entry exists only in the preview harness. It is not in changelog.json and is not a shipped note.' }] }, ...REAL.changelog.entries],
      },
    }
  : REAL;
