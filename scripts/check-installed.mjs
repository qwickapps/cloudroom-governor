// A release must contain what is installed now, or installing it takes fixes away. The install follows the `rupa` branch, so its head is the
// installed build. Run by npm run check:release; a head that does not contain it, or cannot be checked, stops the release.
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const ref = process.argv[2] ?? 'origin/rupa';
try {
  if (ref.startsWith('origin/')) git('fetch', '--quiet', 'origin', ref.slice('origin/'.length));
  git('merge-base', '--is-ancestor', ref, 'HEAD');
} catch {
  console.error(`release check: HEAD does not contain ${ref}, the installed build (or it could not be read). Merge it first.`);
  process.exit(1);
}
console.log(`release check: HEAD contains ${ref} (${git('rev-parse', '--short', ref)}).`);
