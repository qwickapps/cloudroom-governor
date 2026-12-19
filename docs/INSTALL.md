# Install

The governor is a Cloudroom plugin. Cloudroom clones the repository, installs its runtime
dependency (`zod`) and builds the server and the pages itself, so there is nothing to build first.

## Requirements

- Cloudroom with plugin SDK 0.6 or later (the manifest asks for `roomPluginSdk >=0.6.0 <1`;
  Cloudroom refuses the install with a clear message if it is older).
- Git access to this repository from the machine Cloudroom runs on. The repository is private,
  so that machine needs a GitHub sign-in through Git's credential helper (for example
  `gh auth login` followed by `gh auth setup-git`). Cloudroom does not accept a URL with a token
  in it.

## From the Plugins page

1. In Cloudroom, open **Plugins** and choose **Add plugin**.
2. Enter `https://github.com/qwickapps/cloudroom-governor` (the default branch), or
   `https://github.com/qwickapps/cloudroom-governor@<branch-or-commit>` for a specific ref.
3. Review the request and approve it.
4. A **Usage governor** page appears in the sidebar.

From a terminal on the same machine, `room-cli plugin install https://github.com/qwickapps/cloudroom-governor`
does the same, and also waits for your approval in the app.

## First setup

1. Open **Usage governor → Settings**.
2. Check the `local-qwen` policy matches how your local Qwen threads run. It matches any provider
   whose model id contains `qwen`. If your threads use another model id, change the model pattern
   (or set the provider, e.g. `opencode`, to make it more specific).
3. Adjust the other policies' slots and budgets to your plans, or turn off the ones you don't use.
4. If your Director runs under a different plugin id, add it to *Plugins whose threads are P0*.

Nothing running is stopped when you install or change a policy; limits apply to the next start.

## Live check (optional)

On the Cloudroom machine, from a checkout of this repository:

```bash
node scripts/validate-live.mjs --project <projectId> --provider opencode --model <your qwen model id>
```

It starts 4 P2 threads and 2 P0 threads on that model (real tokens), checks that no more than the
policy's cap run at once, that both P0 threads get a slot and that a P2 thread is stopped for one,
then stops and archives everything it started. See [TESTING.md](TESTING.md).

## Turn off or remove

- To stop governing one model, untick *Enabled* on its policy.
- To turn the governor off, disable the plugin on the Plugins page. Cloudroom then stops asking
  it about new messages. If a message it was holding still shows as queued, send it from its card.
- To remove it, uninstall it from the Plugins page. Cloudroom deletes the plugin's code, settings
  and schedules. Whether it also deletes the plugin's database (policies and history) hasn't been
  checked; reinstalling may bring the old policies back.
