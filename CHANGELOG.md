# Changelog

## 1.3.0 — 2026-12-27

- Redesigned Presets with a compact list, model order editor, templates, safe deletion and clear Automatic/Custom controls.
- Added per-account pace controls and searchable Models under Settings.

## 1.2.6

- **Let an account run ahead of pace.** Set this on the command line and choose how much to save for emergencies.
- **Long conversations.** Optimus tries a larger model or alerts the parent thread once.
- **Fewer warnings.** If a computer can’t list its models, Optimus warns at most once a day.

## 1.2.5

- The feedback picture is kept only when what was shared is this Optimus tab, and pointing at an element never copies a label or a name.
- A turn with no output at all is now noticed after 4 minutes and restarted on another model of its preset, not the same one; a pinned model is kept and its parent told at once. Two such stalls on one model within 2 hours close it to new starts for 2 hours, doubling to at most 8, and the page says when it is tried again. A start held by a pace line now always says when it can start.

## 1.2.4

- The ten-minute check for failed threads asked the server for a sort order it does not have, so it never ran. It now runs, once a minute, and a warning about it is logged at most once an hour.

## 1.2.3

- **A failed thread gets a follow-up.** If a thread stays in error for ten minutes without a retry or a move, Optimus alerts its parent once, even when no failure event arrived. A stalled thread that exhausts its restarts gets one move to an eligible preset model or a parent alert.
- **Starts check the right computer.** When a fresh check says the harness is unavailable, the hold names a computer where it is ready. A missing ACP executable closes that harness on that computer. A locked ACP database gets retries after two and ten minutes, switching harnesses for the second when possible.
- **Recovery respects project routes and spending caps.** Moves skip barred lanes and record the model actually set. Copilot monthly quota errors no longer count as completed work.

## 1.2.2

- An install made from main and one made from the rupa branch recorded their storage steps in a different order. Both now start and get every table.

## 1.2.1

- The background provider check now has 30 seconds instead of the 4 meant for starting a thread, and asks each computer by itself, so one slow laptop no longer blanks every provider. The last good lists are kept through a restart, and the page says which computer did not answer and how old its lists are.

## 1.2.0

- **A weekly or monthly window is no longer held by the burn-rate forecast while pace lines are on.** A short burst, stretched over days, held background work at half the allowed use. Its pace line guards it; the forecast still holds short windows and windows without a pace line. Hold messages name the date as well as the time, and `simulate` shows the effect of a changed forecast threshold.
- **A preset never sends a thread to a lane that cannot take it.** Presets list every suitable model; Optimus picks by availability. A thread whose lane is not on its preset now takes the first listed lane that has room for it now: a lane that is rate limited, at its hard stop or past its pace line for the thread's tier is skipped, and an urgent (P0) thread may use a reserve but never a rate limited lane. Before, when no listed lane had room it was moved to the first one anyway (Dec 25: moves to a rate limited Antigravity and to a Codex past its line, every few seconds). With no lane free the thread is not moved and does not start off its preset: it waits, says which lane is closed and why, and is looked at again at every check and on a timer of 30 s to 5 minutes.
- **A folded Family is exactly one compact line.** The line carries the family name, its most urgent state and its counts (short form on narrow screens); the parent card and every descendant, including waiting, running and the selected thread, are hidden. Live refreshes never unfold it; opening it restores the family.
- **Floating Send feedback button on every page.** It replaces the footer report link. The bug/feature form fills in the safe current view, filters, version and coarse browser details, each removable. Optional element or page picture with highlight, automatic cover over thread names and contents, preview, remove and cancel; without capture you can attach a file or send text only. You read the exact text and see where it goes before the Open button works. Nothing is sent by Optimus itself and no new service is used.
- **One-time Star on GitHub offer.** After a first useful success (a change applied, or a usage reset marked used), a small dismissible note links to the official repo. Not now, Don't ask again (permanent) and the link are the only actions; nothing is starred automatically.
- **The dispatch checkpoint always answers before Cloudroom's 10 s limit.** Under load, starts queued behind one slow Cloudroom call and failed with "did not decide within 10000ms" and no `sendAt`, stranding the work. Optimus now defers a decision still running (or failing for a temporary reason: timeout, connection, HTTP 409/5xx) with a short jittered `sendAt` that backs off from 5 s to 60 s, never lets it through unchecked, and joins a repeat ask for the same thread to the decision already running, so nothing runs twice. A decision that was not made is never turned into "proceed" by counting deferrals, and a thread archived or deleted while a decision runs has what that decision took given back. Cloudroom reads on the decision path (thread metadata, catalog, status, tokens) give up after 4 s; a decision running over 30 s is treated as hung and the next ask starts a fresh one. Changes (a thread move or stop) are never cut short, so a slow one can't land after a timeout. Held messages are re-asked once when Optimus starts. (Cloudroom never re-asks a row already marked failed; those need their sender to queue them again.)
- **One move per queued message.** If a message still asks for a model outside its preset, changing lane availability no longer triggers another move. Remove the message and send it again on a listed model. Other work can start while it waits. A refused switch keeps its retry time across restarts.
- **Paid keys and project routes.** Set spending limits and choose which models a project can use. Automatic presets can rank available models using catalog data and local outcomes.
- **Resuming after a hard stop.** A paused thread waits for budget and receives one resume message per pause. Stopping it by hand cancels the resume.

## 1.1.10

- A computer with less than 1 GB of memory free, or swap over 80% full, now starts agent threads one at a time, a minute apart. Under 700 MB, or with swap 90% full, only urgent threads and what you type start, and for a while after it recovers the held ones start one a minute. Messages sent from other threads no longer count as yours. A failed turn that still has no outcome after 3 minutes is reported to the parent.

## 1.1.9

- A person's or lead's own thread whose agent did not start, or that ended in an empty internal error, is now run again after 2 and then 10 minutes. Other errors on your own threads are still left to you.

## 1.1.8

- **Failed threads are picked up.** A thread that fails to start is run again after 2 and then 10 minutes, the second time on another model of its preset. A prompt too big for its model, a sign-out, a model that is gone and an empty monthly quota are each handled by name: nothing is retried blindly, a closed model starts no new work until it works again or its quota resets, and the parent is told once. The Threads page shows a Failed count, why each thread failed and what happens next.

## 1.1.7

- **A folded family is one line.** A folded family now shows exactly one line with its state and counts, with no rows under it, even when threads in it are waiting, running, failed or selected. It stays folded after a reload, and one Collapse all / Open all button beside Group by parent does every family at once.

## 1.1.6

- **A thread just moved keeps its place until it asks again.** It was skipped at once, so later work could jump ahead of a thread that was able to start.
- **A weekly or monthly window is no longer held by the burn-rate forecast while pace lines are on.** A short burst, stretched over days, held background work at half the allowed use. Its pace line guards it; the forecast still holds short windows and windows without a pace line. Hold messages name the date as well as the time, and `simulate` shows the effect of a changed forecast threshold.
- **Waiting agents are no longer stranded under load.** Decisions run one at a time and used to wait on unbounded Cloudroom calls, so a queue of starts behind one slow call failed with "did not decide within 10000ms" and no `sendAt`. Optimus now answers inside 6 s: a decision still running, or failing for a temporary reason (timeout, connection, HTTP 409/5xx), defers the message with a jittered `sendAt` backing off from 5 s to 60 s. An undecided check never becomes "proceed", however many deferrals. A repeat ask for the same thread joins the decision already running, so nothing starts twice, and a thread archived or deleted while a decision runs has what that decision took given back. Cloudroom reads on the decision path give up after 4 s, a decision running over 30 s is treated as hung and the next ask starts a fresh one, and changes (a thread move or stop) are never cut short. Held messages are re-asked once when Optimus starts. (Cloudroom never re-asks a row it already marked failed; those need their sender to queue them again.)
- **A move Cloudroom refuses is asked again after a minute, not at every check.** A held thread that Optimus tried to move to another lane (a pending or running turn answers HTTP 409 "Wait until the agent finishes, then switch") was asked again at every re-ask: thousands of the same "Couldn't move" line, one wasted call each. Now a thread that can't be switched yet is asked again after a minute, then 5 and 15 minutes (other refusals 5 s, 15 s, 1 min, 5 min), a thread whose first turn hasn't run is refused without any call, and "Couldn't move" is logged once per run of refusals. A refused move never starts anything and costs nothing. The wait is kept in memory, so a reload starts the run over.
- **A queued message with a model its preset dropped no longer loops or stalls a lane.** Optimus moved the thread to the preset's model, the queued message kept the old one (it cannot be rewritten), so the thread was moved again every few seconds and never started, and everything behind it on that account waited (Dec 25, over an hour). The thread is now moved once; that message then says "remove it and send it again" and is asked rarely, and a message held over its own model is never ahead of anyone.
- **A preset never sends a thread to a lane that cannot take it.** A thread whose lane is not on its preset takes the first listed lane that has room for it now: a lane that is rate limited, at its hard stop or past its pace line for the thread's tier is skipped, and an urgent (P0) thread may use a reserve but never a rate limited lane. Before, with no listed lane free it was moved to the first one anyway (Dec 25: to a rate limited Antigravity and a Codex past its line). With no lane free it is not moved and does not start off its preset: it waits, says which lane is closed and why, and is looked at again at every check and on a timer of 30 s to 5 minutes. The record is kept in memory (no migration).

## 1.1.4

- **Work waits for room on a busy machine.** Every 30 seconds Optimus reads the room on the machine it runs on: memory available (`/proc/meminfo` MemAvailable), swap in use, and the five-minute load per CPU core. It is short of room when under 10% of memory is free, when swap is 80% or more full with under 25% of memory free, or when the load is 2.5 or more per core; it has room again only once memory is 20% free, swap pressure clears (35%) and the load is under 1.5 per core. While short of room, new agent work on that machine waits (P1 to P3, whoever's account or usage reset would allow it) and asks again every 30 seconds; a person's own message and urgent (P0) work still start, and no running thread is stopped. Overview shows the reason, and History records each hold and release as Optimus's. Other machines can't be read from the server, so they keep today's behaviour; the server's own machine is a thread with no machine, or the Cloudroom machine with this computer's name. Setting: *Wait for room on a busy machine* (`room_guard`, on).

## 1.1.3

- **No prompt about model sources.** Overview's "Where … is spent isn't set yet" note is gone. A source Optimus can't place stays as it was, which is the safe choice: its models run when a thread picks them, and Optimus routes no other work there, so no paid spending starts and no limit changes. Settings and Ask still set a source when you want Optimus to route work to it.

## 1.1.2

- **Optimus decides changes itself.** A change asked for in Ask, or by an agent with `propose`, is applied at once and recorded in History with Undo, instead of waiting for Apply. Only a change that deletes a lane or a preset waits, with the reason and a recommendation. Proposals left from before are settled when the control loop starts: applied when they still validate (recorded as Optimus's), discarded with the reason when they no longer can. Ask reads back what it saved for each thread.
- **Pages open at once.** Every page keeps its last good view in memory and in the browser (`localStorage`, per page, up to 400 KB each) and draws it immediately on open and reopen, refreshing in the background with an indeterminate progress bar under the header. A failed refresh shows how old the view is. The Threads list draws its first 40 families first, and Cloudroom lookups for held threads missing from the list run in parallel. Measured in the test harness with a 250 ms round trip per call: reopening a page went from 270–1,230 ms to 15–90 ms.

## 1.1.1

- **Usage resets.** Overview has a Usage resets card: add a reset your provider gave you (Claude's free reset clears the five-hour and weekly usage once), with its account and expiry. While it is available, Optimus doesn't pace that account (no pace line, pace holds or daily caps; the hard stop stays), so quota that would go unused is used. It asks you to use the reset when the account's fullest window reaches 90%, or 30 minutes before the reset expires, and it notices on its own when the reset was used (usage falls within the same window), then paces again. No provider offers a supported way for a program to see or press a reset, so you add it and press it yourself; a provider hook (`src/core/resets.ts`) takes a supported way once one exists. Turn it off with *Use quota fully while a usage reset is available* in Settings. It never spends paid credits.

## 1.1.0

- **What's New on Overview.** After an upgrade, Overview shows what changed in the version you are running. You can hide it on this browser (Optimus has no user identity, so the choice is kept per browser and per version, and the next version shows its own notes), and the history of earlier versions is one click away.
- **Report a bug or suggest a feature.** A button in the page footer opens a short form with the exact text to be sent, a warning when it looks like it contains a token, key or password, and the browser and system names (coarse, can be switched off). Opening the GitHub issue page sends the title and text to GitHub in the link, and it is posted publicly only when you press Submit there. Copy and Download send nothing. A report marked private is never offered for a public issue and stays copy and download only.
- **Screenshots you can cover first.** Pick a picture, cover private parts or outline the problem, and save it as a file to attach yourself. Nothing is uploaded.
- Shared What's New and feedback components are included as a pinned copy (`src/vendor/shared-plugin`), under the same PolyForm Shield 1.0.0 licence as Optimus; `changelog.json` is the structured changelog, checked against the version by `npm run check:release` and by a test.

## 1.0.1

- **Licence corrected.** 1.0.0 shipped `LICENSE-POLYFORM-SHIELD.txt` with text copied from another
  QwickApps package, which is not the PolyForm Shield License 1.0.0 the package metadata names. The
  file is now the unmodified PolyForm Shield 1.0.0 text (License 1.0.0), followed by a Required Notice line, and
  the summary in `LICENSE` and the in-app Terms match its real terms. QwickApps's notes on what
  competing means stay in `LICENSE-NOTES.md`, apart from the licence. A test pins the text.
- An account that reports a week and a monthly window is capped per day by the week, not the month.
- `.a11y/` is left out of a published package; the README has one install section.

## 1.0.0

First public release: Optimus is source-available under the PolyForm Shield License 1.0.0 and listed on
Cloudroom's Plugins page. It brings together everything in 0.6.x below, and adds:

- **GitHub Copilot is paced like the other accounts.** Its monthly "Chat messages" window, which
  resets on the 1st at 00:00 UTC, now gets a pace line and a daily cap. Before, nothing held a
  Normal-priority reviewer however fast it used the month (#42).
- **Machines by name** everywhere, one scannable row per account with a collapsed Details, and a
  live view that says what a thread did ("Edited README.md +30 -2", "Ran unit tests") and marks
  each step running, done, failed or stopped (#36, #32).
- **Threads and Machines workspace:** counts and Needs attention first, search across everything,
  a list that keeps its place, Live and Recorded activity, read-only machine eligibility, find
  capacity, and a harness-by-machine table (#35).
- **Ask finds idle threads by name,** asks which one when a name fits several, and shows the
  change as before and after (#34).
- **QwickApps branding and licence:** the company icon and the PolyForm Shield 1.0.0 licence (#33).
- Cloudroom host ids in the current files are samples. A few test fixtures still use the maintainers' machine nicknames, and the repository's earlier commits still hold a few real host ids.

## 0.6.11

- **Licence:** Optimus is now licensed under PolyForm Shield 1.0.0 (SPDX `PolyForm-Shield-1.0.0`),
  as QwickApps's public packages are: `LICENSE` sums it up and `LICENSE-POLYFORM-SHIELD.txt` holds
  the full text. The Terms of Use say the same. Earlier builds below shipped under a private
  licence. `package.json` now names the author, the repository and its issues (still private).
- **QwickApps icon:** the company is marked with its genuine icon in the footer of every page, on a
  tile that keeps both brand colours readable in light and dark.

- **Machines:** a new page, between Threads and Presets, shows what each of your Cloudroom
  machines can run, read from Cloudroom's own lists (a registered gateway is a provider like
  any other). A model reads Available, Only on <machine>, Only for threads already using it, or
  Couldn't check with the plain reason. An offline machine is never woken, and a list that
  couldn't be read is never called absent. Looking changes nothing.
- **Waiting versus room:** a free slot kept for Urgent no longer reads as room. The Overview says
  "3 of 3 shared slots busy · 1 free slot kept for Urgent" and "Urgent only", and a thread's
  options and the Presets page no longer offer such a lane as having room. Routing is unchanged.
- **Thread workspace:** Threads opens on the selected thread (why it waits, its next step, Ask
  and Open) beside its machine's models, then the queue, then the details. Families fold; a
  folded family still shows every waiting subagent, and search keeps each family's fold state.
- **Archive and Delete** confirm in a dialog that names the thread and every descendant, with
  Cancel focused first; Delete is marked as dangerous. Cloudroom's family check is unchanged.
- **Presets per machine:** check a preset's models on one machine and pick that machine's own
  models; a thread's preset menu says how many of each preset's models its machine has.
  Choosing one changes only the preset; nothing moves a thread to another machine.
- **Ask** is one button in every page's header. Asking about a thread or a machine puts the
  question in the box, and Ask answers about a machine from its catalog.
- The pages use the approved cooler palette in light and dark (all pairs WCAG AA).

## 0.6.6 (unreleased)

- **Every thread on the Threads page:** the list shows every thread that isn't archived, idle ones
  too, busy ones first, with a box to find one by name. You can give any of them a preset and a
  priority, including threads Optimus has never seen start.
- **A running feed of a thread's activity:** a thread's page shows its newest items as they
  happen (what it ran, edited, read, and said), not one line, read every few seconds.
- **"This thread's log" opens that thread's log:** Cloudroom hands a plugin page its path still
  encoded, so the link fell back to the overview. Optimus now reads the encoded path.
- **Models for a harness that lists none:** an ACP agent such as Hermes may report no model list,
  so its local models couldn't be picked in a preset. Optimus now counts the models its threads
  run on as that harness's list, until the harness reports a real one.

- **Moving a thread to another harness works:** Optimus used Cloudroom's idle-session shortcut for
  every move, and that shortcut only changes the model within a harness, so a move such as Claude
  Code → Codex failed with HTTP 409 "The thread changed". A move to another harness now goes the
  way Cloudroom's own picker and its Director plugin do it: the thread moves in place, and the new
  harness starts a session that reads the earlier conversation. Same-harness moves keep the
  shortcut, which changes the model on the live session.
- **Live Threads view:** each thread shows what it is doing right now in plain words ("Running
  tests · 2 min", "Editing server.ts"), the step of its plan it is on, and an Open button that
  goes to the thread in Cloudroom. A thread's page adds its latest reply and an Open thread button.

- **One way into Ask:** the overview's own "Ask Optimus anything" box is gone; the Ask Optimus
  button at the bottom right (and Cmd/Ctrl+K) opens the panel on every page, with its suggested
  questions. "Ask about this thread" and "Change this proposal" still open it with the question.
- **Threads, plainer:** each thread shows a short title (its first sentence, without markdown,
  links or a greeting) and one plain line on what it is doing now, such as "Working on Claude
  Opus for 12 min" or "Waiting 4 min for room on Claude Code". A thread's page leads with that
  short title and why it runs or waits; the full first message sits under "What it was asked",
  and the step-by-step reasons fold away under "How Optimus decided" (open while it waits). The
  same short titles are used in the overview, logs, Ask and change cards.
- **Model picker:** each provider's tab is its Cloudroom logo (initials where it has none) and
  shows its name only when picked, so more tabs fit. Providers Cloudroom names alike (two
  OpenCodes, say) get a chip that tells them apart, such as "Built-in" and "ACP". The typed
  "provider:model" Add row is gone: models come from each provider in Cloudroom.
- **Harnesses that aren't ready still show their models:** Optimus used to read model lists only
  from providers Cloudroom called ready, so a harness whose readiness Cloudroom couldn't confirm
  (a local Hermes, say) showed no models. It now reads every provider Cloudroom lists; a
  not-ready one is marked in the picker with a note, and its models wait until it is ready.
- **Readable provider logos:** Cloudroom draws each provider's mark, as in its own model picker: the
  logo as a mask in the text colour, so dark logos read on a dark page. A harness that isn't ready
  has a dashed outline instead of fading.
- **No more Done button in the model picker:** "Manage agents in Settings" and a "+" (Connect agent)
  open Cloudroom's Settings → Agents, where models come from.
- **Contrast fix:** a style reset outranked the button styles, so primary buttons and the Ask button
  drew body text on the accent colour (2.2:1 in dark mode). Inputs and switches now have borders
  at 3:1.
- **Accessibility checks:** theme contrast against WCAG AA in the unit tests, axe on every page in
  light and dark, and axe in Chromium (contrast included) as its own CI job. See
  docs/ACCESSIBILITY.md.

## 0.6.3 (unreleased)

- **No defaults from one person's setup:** a new install starts with policies for the two accounts
  every Cloudroom has (Claude Code and Codex), and every other provider gets a policy of its own
  when Optimus first sees it. The old seeds (a `local-qwen` pool that called any `*qwen*` model
  local, and a Hermes agent pool) fit one fleet only. The Average and Lightweight presets no
  longer start on a local Hermes harness. An install that has already run threads keeps all of
  its policies and presets as they are.

## 0.6.1 (unreleased)

- **Usage checks no longer pile on top of Cloudroom's own:** Optimus reads account usage from
  Cloudroom's usage store (the readings its usage box shows) instead of asking the provider
  itself. Cloudroom asks Claude on its own schedule and keeps the last good reading through a
  pause, so Optimus adds no asks to the account. It asks the provider only when that store is
  off or doesn't list a machine.
- Pace and spend are worked out over the time since an account's reading last changed, since
  the store hands back the same reading until it reads again.

## 0.6.0 (unreleased)

The redesigned Optimus page, from the approved mockups, with the change engine behind it.

- **Overview:** one sentence on what's running and waiting, each account's week and 5-hour
  window with use, forecast to the reset and the pace line, local lanes by slot, changes
  waiting for your OK, threads waiting now and the latest events.
- **Threads:** every running and waiting thread; for one, why it runs where it does, step by
  step, and what you can do: keep waiting, start it on another model that has room this time,
  start it now as Urgent, or change its preset or priority.
- **Ask Optimus, on every page:** not a tab but a panel beside every page (a sheet on a phone),
  opened by the floating button, Cmd/Ctrl+K, a box on the overview or "Ask about this thread".
  It knows which page and thread you are looking at. A question or a change in your own words. A model (one cheap call, yours to pick in
  Settings) answers from the governor's state; a requested change comes back as a proposal with
  its forecast and nothing applies until you press Apply. Without a model it answers from the
  governor alone.
- **Presets:** each preset's models in order with whether each has room now, an editor (order,
  effort, needs, step down), the preset for new threads, and how priority differs.
- **Settings:** the accounts Optimus found, saying which account an unknown lane spends, how hard
  to use each account (Careful, Balanced, Use it all), what to keep back for urgent threads, Ask's
  model, and every lane and setting under Advanced.
- **History:** every change, from the page, Ask, the terminal or an agent, with who made it and
  Undo. Agents' proposals wait here for Apply or Discard.
- **Logs:** every event, filtered by kind, thread, lane, time and words, paged, and live: new
  events appear as they happen.
- **Settings inside Cloudroom:** the Optimus section in Cloudroom's settings is the same modern
  page (accounts, model sources, targets), with a product header, and Advanced lanes and settings
  as grouped cards with switches instead of a long form.
- **Branding:** an Optimus icon (sidebar and menus), light and dark store tiles, a 1280×640
  banner, and a QwickApps footer on every page: version, tagline, copyright, terms, privacy,
  contact and qwickapps.com (no source link: the plugin is closed source). The Ask panel and brand pieces are built to be reused by
  Wall-E (docs/REUSABLE_UI.md).
- **Store settings, not published:** a short store description, PLUGIN_OVERVIEW.md rewritten,
  the store category and publisher in package.json, a private licence (LICENSE) and an
  .npmignore that keeps tests and docs out of the package (docs/MARKETPLACE.md says how to
  publish when you choose to).
- **Terms and privacy inside the plugin:** Terms and Privacy in the footer open Optimus's own
  pages (shared pieces in src/ui/brand/legal.ts and LegalPage.tsx, with each plugin's own facts),
  not pages on qwickapps.com.
- The page follows Cloudroom's light or dark theme and fits a phone.
- CLI: `logs`, `changes`, `propose` (from a thread it only proposes), `undo` (operator only) and
  `ask`.
- Every change from the page now goes through the change log, so each can be undone.

Usage checks (Raaj, Dec 19):

- **Why Claude usage couldn't be read:** Optimus asked Anthropic every minute, and twice for the
  same account (once for the server, once for the machine signed in to it), so Anthropic kept
  pausing the check. A good reading then started the backoff over at 2 minutes. Now each account
  is asked once a round, every 5 minutes by default, not at all while paused, and a check that
  keeps getting paused is asked less and less often. One account keeps one name ("claude-code"),
  where a paused server read used to make the machine's reading a second account. A pause is
  logged once an hour, not at every pause.
- **Settings head like Wall-E's:** an Open Optimus button and a status line in Cloudroom's
  settings section. docs/SHARED_LAYOUT.md lists the layout both plugins share.

Fixes from the Wall-E review:

- **Footer** no longer shrinks to a narrow column in Cloudroom's settings: it takes its panel's
  full width.
- **Terms and privacy** ship inside the plugin (see above).

Fixes from Wall-E's review of the shared pieces:

- **Other plugins can't change Optimus:** every rpc that changes settings, lanes, presets,
  threads, tags or changes, and Ask, refuses a call from another installed plugin. Reads stay open;
  Optimus's own page and Cloudroom's CLI work as before.
- **Ask links only fill the box:** an old `ask?q=` link opens Ask with the question typed in, not
  sent.
- **Ask panel sized to Optimus's own panel, not the window:** docked beside the page only when the
  panel is wide, over its right side when it's mid-size, and a modal sheet on a phone-sized panel
  (Tab stays inside, Esc and the backdrop close it). Focus goes back where it was on close. ⌘K and
  Esc work only while you're in Optimus. Suggested questions wait while an answer is coming.
- **Ask in Cloudroom's settings section** too, without ⌘K there.
- Phone layouts, the model picker and the footer follow the panel's measured width, not the
  window's.

Fixes from the second install:

- **Closed source:** no source link anywhere; a private licence (LICENSE), no repository in
  package.json, and tests and docs kept out of the published package. Contact goes to
  qwickapps.com/pages/contact; terms and privacy are pages inside Optimus.
- **Paused usage checks** show as "Usage check paused", say when the reading in use was taken,
  and give the wait of the machine that was paused (it gave another machine's before).
- **Fable** (and Haiku, and any "[1m]" model) counts as long context when its list is silent, so
  Super Smart can use it.
- **Removed harnesses:** a preset or fallback that names a harness Cloudroom no longer has (Hermes
  lead) moves to the sibling harness that offers the same model (Hermes agent), as a change in
  History you can undo. Lanes on a removed harness say so instead of "Not ready".
- **Upgrades:** build 2e84aa4 edited a shipped migration (the seeded presets), and Cloudroom
  refuses a plugin whose recorded migration changed. The statement is back as it shipped, and a
  test now upgrades over every installed build the way Cloudroom migrates.
- **Preset cards:** wider columns; each model shows its name on its own line, then where it runs
  and its state, so names no longer wrap word by word. Free models say "Free, has room", not
  "Local". Brand names keep their spelling (OpenCode).

Fixes from the first install:

- **Model moves:** Cloudroom refused every move with HTTP 400, because a move to a lane that
  names only a provider (a fallback like "codex") sent no model. A move now always names the
  harness and the model together (the provider's default model from its list) and never asks
  Cloudroom to resend. With no model list yet, it doesn't call Cloudroom and says why.
- **Model sources:** a harness like OpenCode or Hermes is a route that reaches many providers,
  so Settings no longer asks "which account" per harness. It asks once per source, read from the
  model id (OpenCode's free models, Anthropic, a custom endpoint…): an account, your machine, a
  free tier or pay per use. A source set to an account counts against that account's budget and
  pace through every harness. OpenCode's free models start as a free tier.
- **Not governed:** a harness covered by its lane is no longer listed as not governed because of
  threads seen before the lane was added.
- **Throttled usage checks:** when a provider throttles its usage check, Optimus keeps the last
  good reading for up to 4 hours instead of falling back to the token budget, asks that provider
  again only after a backoff (2 minutes, doubling to 30), and keeps reading the others.
- **Presets:** each model shows why it can't be used, in words, with a one-tap fix where its list
  only lacks a capability. Claude Opus and Sonnet, GPT-5 and later, and Gemini count as long
  context when their list doesn't say. A model that isn't ready shows as Not ready.
- **Model picker:** adding models works like Cloudroom's own picker: a tab per provider, search
  across all of them, harness models grouped by source, and the provider's own model names.

## 0.5.0 (unreleased)

Presets and priority: the governor picks a thread's model from what it needs, separately from
who goes first.

- The plugin is now called Optimus on its page, in the sidebar and in held-message reasons
  ("Optimus: <reason>"). Its plugin id, `room-cli usage-governor` commands, skill and data are
  unchanged, so an existing install keeps its policies and history.
- Presets: Super Smart, Smart, Average and Lightweight to start with (examples to edit), each an
  ordered list of models, a reasoning effort and needs (vision, long_context, or your own tags).
  `default_preset` gives new threads one; it is off until you set it.
- Model catalogs: each ready provider's model list is read with its context window and vision,
  and you can tag models yourself (`model tag`). A model with an unknown capability is never
  chosen for a preset that needs it, and one missing from its provider's list is never chosen.
- The resolver: a model someone picked is used as is. Otherwise a thread with a preset runs on
  the first model of the preset with room, in the preset's order, moving at a turn boundary at
  the preset's effort; it stays while that model has room and goes back to the first after the
  return checks. It steps down to another preset only when its own says so. With no usable model
  in the preset it runs where it is. Giving a thread a preset hands the choice to the governor.
- Priority stays separate: changing one never changes the other. A priority set by hand keeps
  its reason (`priority --reason`, the rpc), shown by `explain`.
- Hermes: the governor picks the model of Hermes threads that have a preset (option A), and
  `reserve` / `release` let Hermes child calls take account budget in the same queue as thread
  starts (option C). See docs/HERMES.md.
- A thread moved to another lane stops counting as waiting on the old one.
- CLI: `preset list|set|delete`, `thread-preset`, `models`, `model tag`, `reserve`, `release`,
  `spawn --preset`; rpcs for presets and a thread's preset. The dashboard shows each thread's preset.
## Unreleased

Recovery from failed turns.

- A turn that fails on the network, the provider or an app restart is retried by itself with
  `threads.retry` after a backoff (30 s, doubling, ±20% jitter, at most 3 retries). The retry
  goes through the checkpoint, so it waits for budget and can move to a fallback lane.
- A rate-limited turn is retried once the provider's limit lifts (it used to stay failed).
- A full context window is compacted, then retried once.
- Left for a person, with a `recovery_escalated` event: failures a retry can't fix (auth,
  billing, bad request ...), a turn past its retry cap, a policy past 12 retries in an hour, a
  turn that began before the machine last booted, and a retry that can't be queued.
- A person's own (P1) threads are not retried unless `recovery_retry_interactive` is on.
- Settings: `recovery_enabled`, `recovery_max_attempts`, `recovery_backoff_ms`,
  `recovery_backoff_max_ms`, `recovery_storm_limit`, `recovery_retry_interactive`.
- Provider outages: 3 network or provider failures in a row on one provider (connection failed,
  stream cut, overloaded, or HTTP 5xx/408; not output-limit or internal errors), all within 10
  minutes of the first, mark it down for 5 minutes. Its agent work moves to a fallback lane or
  waits rather than failing there, and no work moves onto it. After the pause one turn at a time
  tries it while other agent work keeps waiting (about 30 s at a time) or moves; that try failing
  doubles the pause (up to an hour), a normal turn clears it. Long after a pause, failures count
  from scratch. A person's own message is never held. Health is per provider, not per model or
  machine. Settings: `outage_failures`, `outage_window_ms`, `outage_cooldown_ms`,
  `outage_cooldown_max_ms` (at least `outage_cooldown_ms`).

Stalled turns and the Director.

- A running turn with no progress for 10 minutes (no new items, output or token use), or one
  Cloudroom's idle watchdog fired on with nothing since, is stopped and queued again with
  `threads.retry` through the checkpoint, its reason restating the thread's goal. If Cloudroom
  won't queue it, the thread is sent a message to carry on instead.
- A turn waiting on a person's answer, background agents or commands, or its machine is not
  counted as stalled.
- At most 2 restarts per thread in 24 hours, and retries and restarts share the hourly storm
  limit per policy. Past them, or when the turn can't be stopped twice, a `stall_escalated` event
  and the turn is left for a person.
- The Director is always watched and restarted (P1 threads only with
  `recovery_retry_interactive`); each of its stalls also gets a `director_stalled` event.

Recovery replay.

- A replay suite for recovery (`test/replay/recovery-replay.test.ts`, with `RecoveryWorld` in
  `sim.ts`): a blip storm on 20 threads with repeated `turn.failed` events, a provider outage and
  its recovery, stalled turns among quiet ones that are working, recovery paths that meet (a
  restart and Cloudroom's own idle stop, a person's stop, a rate limit), and a seeded mixed day.
  After every step it checks slots against caps, leases against running turns, the breaker, single
  retries, the storm limit, and events against `recovery_attempts`.
- Fix: a failed turn's retry now counts stall restarts, as well as retries, against the hourly
  storm limit (the replay found the two together could pass it). Its escalation reads
  "N retries and restarts on ... in the last hour".
- A turn stopped on purpose (`manual-stop`) is no longer retried as a failure.
- The stalled turn's slot is freed at the stop, so its restart goes through admission and gets a
  lease and stall check of its own; the stopped turn's late idle no longer frees the restarted
  turn's slot.
- A turn with a tool call or command still open (an `item/started` with no `item/completed`) is
  waiting on it: it counts as stalled only after `stall_open_item_ms` (60 min).
- The restart names the stalled turn's own request (`turnRequestId`, from its
  `client/turn/requested` event) and records the turn Cloudroom queued; without one, Cloudroom
  picks and the attempt says so.
- Cloudroom's watchdog only counts when it fired after the newest progress the governor saw.
- Cloudroom's own idle stop (`provider-turn-idle`) is not retried when the governor restarted
  that thread's stall in the last 5 minutes; otherwise it is retried as a `stall` failure.
- A stall left `pending` for 5 minutes is handled again; a person's own stalled thread gets a
  `stall_left` event.
- Settings: `stall_enabled`, `stall_after_ms`, `stall_max_restarts`, `stall_open_item_ms`. Stalls
  are recorded in `recovery_attempts` (no migration).

## 0.4.0 (unreleased)

Pools and reservations: one budget per upstream account, whatever lane its work comes through.

- Every lane on an account draws on one pool: a start through Claude Code and one through a
  Hermes lane that declares the Claude account (`quota_provider`) see each other's forecast.
- Reservations: admitting a start reserves its slots and its forecast turn on every account pool
  it draws on, in the same step. The reservation shrinks as the turn runs (never below a quarter
  of a turn), is released when the turn ends, fails or is stopped, is kept across restarts, and a
  stray one is cleared on the next check. This replaces the per-lane "running / 2 + 1" forecast.
- `upstream`: `local` marks a policy for a model on a machine of yours (the seeded `local-qwen`
  is marked on upgrade). An ACP lane with neither an account nor `local` is unverified: it runs
  where it was picked, is never a fallback target, and shows "account unknown" on the dashboard.
  The seeded `hermes` policy is unverified until you set its account or mark it local.
- Read-only views: `pools` (each account and the lanes on it), `explain <thread>` (why it runs or
  waits, what it counts against, where it could move) and `simulate --change <json>` (what a
  settings or policy change would start, hold or stop, applied in a transaction that is always
  rolled back). Each is a CLI command and an rpc for the pages to come.
- Held messages store when they are asked again, for `explain`.

## 0.3.0 (unreleased)

Adaptive pacing from the fleet's lane router, inside the governor's queue.

- Every provider account's usage windows are read in one call; a policy for one provider uses
  its account by itself when it reports usage. Readings out of range, or resetting more than 8
  days out, are refused.
- Pace line per window (day N of a week allows N/7, hour N of a 5-hour window N/5, less a
  10-point reserve). P2/P3 need 3 points of slack after a forecast of what running work will
  still use; held work gets `sendAt` at the step that opens and starts again by itself. P1 may
  use the line and the reserve. Starts slow down up to 4x as slack shrinks. The fixed 55/70/80%
  thresholds now apply only to token budgets and windows of unknown length.
- Daily caps: 14 points of an account's week per day for P2/P3, 6 per agent thread.
- Lanes: a policy's `fallbacks` (seeded Claude Code ↔ Codex). Held agent work moves to the
  eligible lane with the most slack per day, with `threads.update` at a turn boundary, and goes
  home after 2 checks and 30 minutes. Picked models and messages a person sent are never moved.
- The Director is governed: it moves rather than spend a lane's reserve, and waits when a window
  is used up (`p0_stop_pct`).
- Policies added by themselves for ready providers nothing covers (`auto-<provider>`).
- Operator switches: `hold_new_work`, `pace_line_enabled`, `reroute_enabled`, `auto_policies`.
- Rate-limit hold without a reset time: 30 minutes (was 1).
- Dashboard and `status` show the pace line, today's use, moved threads and automatic policies.
- Replay tests: a week of fleet work with no governor, 0.2's limits, and adaptive pacing.

Fixes from the review of 719a111:

- A picked provider or model (a spawn-time pick included) pins the thread for its whole life.
- A thread switched by hand after a move keeps that choice; the old home is forgotten.
- A held thread holds up only threads that count against the same policy, and only when it
  could start itself; order among threads that can start is unchanged, also under secondary
  policies.
- A missing or stale usage reading never stops running work or moves it; new work follows the
  token budget, and the state shows on cards, the dashboard and in events.
- Usage is read per machine; accounts are told apart by their email. Daily caps count only the
  weekly window.
- Decisions run one at a time, so starts arriving together can't both pass a cap.

## 0.2.1 (unreleased)

Fixes from the review of PR #1.

- Token budgets charge only usage after a thread is first admitted (a baseline is taken at
  admission); earlier, lifetime usage was charged at once. The ledger written by 0.2.0 is cleared
  on upgrade. Cached input counts at `cache_read_weight` (default 0.1). A counter that restarts
  counts from zero again; after a model switch usage goes to the new policy.
- Budgets come from the provider account's 5h and weekly usage (`quota_provider`, read with
  `bb.sdk.system.usageLimits`), so usage outside governed threads counts. The stricter window
  wins. A pace forecast holds P3, then P2, when a window would be used up before it resets.
  Unreadable or stale account usage falls back to the token budget, shown on the dashboard.
- A preempted thread keeps its slot until it has actually stopped; the stop is asked again,
  never timed out into an extra running thread. A resume that fails to send is retried.
- At the hard stop only P0 starts, and running P2/P3 threads are stopped and resume later.
- A thread counts against every matching policy; providers no policy covers are listed.
- Rate-limit holds use the blocked window's reset (the latest, if several).
- Hand-set tiers no longer expire.
- Pace forecast and recovery adopted from the fleet's usage gate: thinned EWMA projection to the
  reset, a projection latch (hold at 100%, release after 3 readings under 90%), budget-level
  hysteresis, and big drops within a window believed only after 3 matching readings. A new
  window clears the pace hold.
- Model-only usage windows (e.g. "7d fable") count only for policies aimed at that model.
- Threads started since the last account reading reserve 2 points each (`inflight_reserve`).
- P0, policy and setting changes are refused from inside a thread.

## 0.2.0 (unreleased)

Rebuilt as a native Cloudroom plugin (`room-plugin-usage-governor`), installed from the Plugins page.

- Governs every thread start through Cloudroom's `message.dispatch` checkpoint: per-model
  concurrency caps with slots kept for P0, launch pacing, rolling-window budget tiers, P0
  preemption of P2/P3 with automatic resume, and provider rate-limit holds.
- Tiers from where a thread came from (Director P0, Automations P3, subagents P2, others P1),
  thread metadata, or set by hand.
- Usage governor page inside Cloudroom: dashboard (slots, budgets, burn rate, running and held
  threads, events) and settings (policies and global options).
- `room-cli usage-governor status|policy|settings|priority|spawn|cleanup`.
- Agent skill and plugin overview.
- Core, plugin (SDK fake host) and page tests, including the spec 7.6 scenario; a live check
  script for a real install.

## 0.1.0

Standalone daemon, CLI and local web UI driving `room-cli`. Replaced by 0.2.0.
