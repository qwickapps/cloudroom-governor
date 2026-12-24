#!/usr/bin/env node
// release check: release consistency for a plugin repo. Run it from the plugin's root (npm run check:release).
//   node scripts/vendor-shared-plugin/check.mjs [--plugin-id usage-governor] [--changelog changelog.json] [--markdown CHANGELOG.md] [--ignore-before 1.0.0]
// Git tags are read from the checkout: in CI fetch them (actions/checkout with fetch-depth: 0, or `git fetch --tags`), or tags are not checked.
// Plain JavaScript, so it runs without a build step.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { checkRelease } from './release-check.js';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const changelogPath = opt('--changelog', 'changelog.json');
const markdownPath = opt('--markdown', 'CHANGELOG.md');
if (!existsSync(changelogPath)) {
  console.error(`release check: ${changelogPath} not found. Every plugin keeps a structured changelog.`);
  process.exit(1);
}
let tags = [];
try {
  tags = execFileSync('git', ['tag', '--list'], { encoding: 'utf8' }).split('\n').map((t) => t.trim()).filter(Boolean);
} catch {
  /* not a git checkout: tags are skipped */
}
const problems = checkRelease({
  packageVersion: pkg.version,
  ...(opt('--plugin-id') ? { pluginId: opt('--plugin-id') } : {}),
  changelogJson: JSON.parse(readFileSync(changelogPath, 'utf8')),
  ...(existsSync(markdownPath) ? { markdown: readFileSync(markdownPath, 'utf8') } : {}),
  tags,
  ...(opt('--ignore-before') ? { ignoreBefore: opt('--ignore-before') } : {}),
});
if (problems.length === 0) {
  console.log(`release check: ${pkg.name} ${pkg.version} is consistent with ${changelogPath}.`);
  process.exit(0);
}
for (const p of problems) console.error(`release check: [${p.code}] ${p.message}`);
process.exit(1);
