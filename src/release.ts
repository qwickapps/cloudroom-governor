// What this build is: the installed version and its changelog.
import { CHANGELOG } from './changelog.js';
import { parseChangelog, type Changelog } from './vendor/shared-plugin/whats-new/changelog.js';
import { VERSION } from './version.js';

const parsed = parseChangelog(CHANGELOG);
if (!parsed.changelog) throw new Error(`The changelog is invalid: ${parsed.errors.join('; ')}`);

export const RELEASE: { pluginId: string; version: string; changelog: Changelog } = { pluginId: 'usage-governor', version: VERSION, changelog: parsed.changelog };
