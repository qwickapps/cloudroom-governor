# QwickApps Cloudroom Plugins: Privacy Policy

*Draft for review. Proposed address: https://qwickapps.com/pages/cloudroom-plugins-privacy.
Last updated: [date of publishing].*

This policy covers the Cloudroom plugins made by QwickApps, a business name of Raajkumar
Enterprises, LLC ("QwickApps", "we"): Optimus, the usage governor, and Wall-E, the fleet
cleaner, and any later QwickApps plugin that links here.

## The short version

The plugins run inside your own Cloudroom, on machines you control. QwickApps does not run a
server for them, does not receive your data, and does not track how you use them. What the
plugins store stays in your Cloudroom.

## What the plugins store, and where

Each plugin keeps its own data in your Cloudroom's plugin storage, on your server. Nothing is sent
to QwickApps.

**Optimus** stores:

- Thread details it needs to pace work: thread ids and titles, which agent and model each thread
  uses, its priority and preset, and token counts.
- Usage readings for each provider account Cloudroom reports, including the account's sign-in
  email where the provider gives one, so two accounts on different machines are kept apart.
- Its settings, its policies and presets, and a history of every change with who made it
  (you, an agent, or the command line).
- An event log of what it did and why (a thread held, moved, stopped or restarted).

Events, usage records and thread details are deleted after the number of days set in Settings
("Keep history for", 14 days unless you change it). The change history is kept until you delete
the plugin's data.

**Wall-E** stores the results of its checks and the clean-up actions it took or proposes, in the
same way. [To confirm against the Wall-E release: which machine and repository details it keeps,
and for how long.]

## What leaves your Cloudroom

- **Ask.** When you use Ask, the plugin sends your question and a summary of its current state
  (for Optimus: accounts, usage, threads and settings) to the AI model you chose, through
  Cloudroom. That provider handles it under its own terms and privacy policy. QwickApps does not
  see it.
- **Your providers.** The plugins act through Cloudroom on the providers and services you
  connected (for example Claude Code, Codex, GitHub). Those services handle that activity under
  their own terms.
- **Nothing else.** The plugins have no analytics, crash reporting, advertising or tracking, and
  do not contact QwickApps.

## Your choices

- You can turn Ask off by not using it; the plugins work without it.
- You can shorten how long history is kept in Settings.
- Removing a plugin and its data in Cloudroom deletes what it stored.

## Children

The plugins are tools for running software agents and are not meant for children under 13.

## Changes

We will post any change to this policy on this page and update the date above.

## Contact

Questions about this policy: https://qwickapps.com/pages/contact.
