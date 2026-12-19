# Testing a build on the fleet

Cloudroom updates a plugin in place, keeping its settings, secrets, schedules
and data, only when the plugin was installed from a branch. A plugin installed
from a commit is locked to it, and moving it means removing it, which deletes
its settings, secrets and schedules (but keeps its database).

## The `rupa` channel

`rupa` is the branch the fleet machine runs. Install the plugin once from it:

```
room-cli plugin install git:https://github.com/<owner>/<repo>.git@rupa
```

To switch builds, move the branch, then update the plugin (Plugins page,
Update, or `room-cli plugin update <plugin-id>`):

```
git push --force origin <commit-or-PR-branch>:refs/heads/rupa   # test a build
git push --force origin origin/main:refs/heads/rupa             # back to main
```

Before each update Cloudroom saves the plugin's state and rolls back by itself
if the new build doesn't start.

## Migrations

Cloudroom records a hash for each storage migration index and refuses to start
a build whose statement at a recorded index changed. So:

- Never edit, reorder or reuse a migration that main has. Append after its last.
- Rebase a test build onto main before it goes onto `rupa`.
- Once a build has run on `rupa`, treat its migrations as shipped.

CI runs `scripts/check-migrations.mjs`: it fails a PR whose migrations don't
extend main's, and warns when they don't extend the build `rupa` runs now.
Going back from a test build to main works (extra recorded migrations are
ignored), but the next main build must keep the test build's migrations in the
same order, or that test build's data has to be cleared first.
