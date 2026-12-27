// The structured changelog (what the What's New card shows). changelog.json is the source the release check reads; a test pins this copy to it, so the
// app never has to import JSON.
import type { Changelog } from './vendor/shared-plugin/whats-new/changelog.js';

export const CHANGELOG: Changelog = {
  "plugin": "usage-governor",
  "entries": [
    {
      "version": "1.3.0",
      "date": "2026-12-27",
      "highlights": [
        {
          "kind": "new",
          "title": "Presets made clear, and pace controls for each account",
          "body": "See each preset, its model now, and the work that uses it in one compact list. Edit model order, start from a template, and move work safely when deleting a preset. Settings now has account pace controls and a searchable Models list."
        }
      ]
    },
    {
      "version": "1.2.6",
      "date": "2026-12-27",
      "highlights": [
        {
          "kind": "new",
          "title": "Let an account run ahead of pace",
          "body": "Set this on the command line and choose how much to save for emergencies."
        },
        {
          "kind": "fixed",
          "title": "Long conversations",
          "body": "Optimus tries a larger model or alerts the parent thread once."
        },
        {
          "kind": "improved",
          "title": "Fewer warnings",
          "body": "If a computer can’t list its models, Optimus warns at most once a day."
        }
      ]
    },
    {
      "version": "1.2.5",
      "date": "2026-12-27",
      "highlights": [
        {
          "kind": "fixed",
          "title": "A model that answers nothing is left quickly",
          "body": "A turn with no output at all is now noticed after 4 minutes and restarted on another model of its preset, not the same one; a pinned model is kept and its parent told at once. Two such stalls on one model within 2 hours close it to new starts for 2 hours, doubling to at most 8, and the page says when it is tried again. A start held by a pace line now always says when it can start."
        },
        {
          "kind": "fixed",
          "title": "Feedback pictures and pointing keep private things out",
          "body": "The feedback picture is kept only when what was shared is this Optimus tab, and pointing at an element never copies a label or a name."
        }
      ]
    },
    {
      "version": "1.2.4",
      "date": "2026-12-27",
      "highlights": [
        {
          "kind": "fixed",
          "title": "Failed threads are really checked on the live server",
          "body": "The ten-minute check for failed threads asked the server for a sort order it does not have, so it never ran. It now runs, once a minute, and a warning about it is logged at most once an hour."
        }
      ]
    },
    {
      "version": "1.2.3",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "A failed thread gets a follow-up",
          "body": "If a thread stays in error for ten minutes without a retry or a move, Optimus alerts its parent once, even when no failure event arrived. A stalled thread that exhausts its restarts gets one move to an eligible preset model or a parent alert."
        },
        {
          "kind": "fixed",
          "title": "Starts check the right computer",
          "body": "When a fresh check says the harness is unavailable, the hold names a computer where it is ready. A missing ACP executable closes that harness on that computer. A locked ACP database gets retries after two and ten minutes, switching harnesses for the second when possible."
        },
        {
          "kind": "fixed",
          "title": "Recovery respects project routes and spending caps",
          "body": "Moves skip barred lanes and record the model actually set. Copilot monthly quota errors no longer count as completed work."
        }
      ]
    },
    {
      "version": "1.2.2",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "Installs from either branch upgrade cleanly",
          "body": "An install made from main and one made from the rupa branch recorded their storage steps in a different order. Both now start and get every table."
        }
      ]
    },
    {
      "version": "1.2.1",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "Provider names and lists stay on the page",
          "body": "The background provider check now has 30 seconds instead of the 4 meant for starting a thread, and asks each computer by itself, so one slow laptop no longer blanks every provider. The last good lists are kept through a restart, and the page says which computer did not answer and how old its lists are."
        }
      ]
    },
    {
      "version": "1.2.0",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "One move per queued message",
          "body": "A stale message stays out of the queue even when another lane opens. If it still asks for a model outside its preset, remove it and send it again on a listed model. Refused switches keep their retry time across restarts."
        },
        {
          "kind": "new",
          "title": "Paid keys, project routes and automatic presets",
          "body": "Set key budgets, choose the models a project can use and rank preset lanes using the catalog and local outcomes."
        },
        {
          "kind": "fixed",
          "title": "Pacing and resumes",
          "body": "Weekly and monthly windows with pace lines ignore short bursts in the forecast. A thread paused at a hard stop waits for budget before resuming once."
        },
        {
          "kind": "improved",
          "title": "Compact families and feedback",
          "body": "Fold a family to one line. Review feedback and optional pictures before sharing. You can dismiss the one-time GitHub star invitation."
        }
      ]
    },
    {
      "version": "1.1.10",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "A short-of-memory server takes no new agent work, and a cut-off failure is not left silent",
          "body": "A computer with less than 1 GB of memory free, or swap over 80% full, now starts agent threads one at a time, a minute apart. Under 700 MB, or with swap 90% full, only urgent threads and what you type start, and for a while after it recovers the held ones start one a minute. Messages sent from other threads no longer count as yours. A failed turn that still has no outcome after 3 minutes is reported to the parent."
        }
      ]
    },
    {
      "version": "1.1.9",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "Your own threads are retried when they never start",
          "body": "A person's or lead's own thread whose agent did not start, or that ended in an empty internal error, is now run again after 2 and then 10 minutes. Other errors on your own threads are still left to you."
        }
      ]
    },
    {
      "version": "1.1.8",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "Failed threads are picked up",
          "body": "A thread that fails to start is run again after 2 and then 10 minutes, the second time on another model of its preset. A prompt too big for its model, a sign-out, a model that is gone and an empty monthly quota are each handled by name: nothing is retried blindly, a closed model starts no new work until it works again or its quota resets, and the parent is told once. The Threads page shows a Failed count, why each thread failed and what happens next."
        }
      ]
    },
    {
      "version": "1.1.7",
      "date": "2026-12-26",
      "highlights": [
        {
          "kind": "fixed",
          "title": "A folded family is one line",
          "body": "A folded family now shows exactly one line with its state and counts, with no rows under it, even when threads in it are waiting, running, failed or selected. It stays folded after a reload, and one Collapse all / Open all button beside Group by parent does every family at once."
        }
      ]
    },
    {
      "version": "1.1.6",
      "date": "2026-12-25",
      "highlights": [
        {
          "kind": "fixed",
          "title": "A short burst no longer holds work for days",
          "body": "On a weekly or monthly limit, a few busy hours were stretched over the remaining days and background work waited while the account was at half its allowed use. Those limits are now guarded by their pace line alone; the 5-hour session window keeps the early hold. Hold messages now name the date."
        },
        {
          "kind": "fixed",
          "title": "Waiting agents no longer get stranded under load",
          "body": "Under load, several waiting agents could fail with \u201cdid not decide within 10000ms\u201d and no time to try again, leaving their work stranded. Optimus now always answers inside six seconds. If its decision isn\u2019t ready, or Cloudroom is slow, the message waits and is asked again after a short, growing, randomised pause (5 to 60 seconds). It never starts on an undecided check, however many times it waits, and a repeat ask never starts the work twice."
        },
        {
          "kind": "fixed",
          "title": "A refused move is no longer asked again at every check",
          "body": "When Cloudroom would not switch a waiting thread to another lane (its turn was pending or running), Optimus asked again every few seconds and filled the log. It now asks again after a minute, then 5 and 15 minutes, says so once, and never starts anything off the lane meanwhile."
        },
        {
          "kind": "fixed",
          "title": "A message with a dropped model no longer stalls a lane",
          "body": "After a preset changed, a waiting message that still named the old model made Optimus move its thread every few seconds without ever starting it, and everything behind it on that account waited. The thread is now moved once, the message asks you to send it again, and it holds nobody else up."
        },
        {
          "kind": "fixed",
          "title": "A preset skips a lane that cannot take the thread",
          "body": "Presets list every suitable model, never the current limits, and Optimus picks by availability. A thread whose lane is not on its preset used to be moved to the first listed lane even when that lane was rate limited, at its hard stop or past its pace line. It now takes the first listed lane that has room for it now, an urgent thread may use a reserve but never a rate limited lane, and with no lane free it waits where it is, says which lane is closed and why, and does not start off its preset."
        }
      ]
    },
    {
      "version": "1.1.4",
      "date": "2026-12-25",
      "highlights": [
        {
          "kind": "new",
          "title": "Work waits for room on a busy machine",
          "body": "Optimus reads the memory, swap and load of the machine it runs on. When that machine is short of room, new agent work there waits, even while a usage reset lets the account run fully, and starts on its own once the machine has room again. Running threads are never stopped for this, and your own messages and urgent work still start. Overview says why, and History records each hold and release. Turn it off with Wait for room on a busy machine in Settings."
        }
      ]
    },
    {
      "version": "1.1.3",
      "date": "2026-12-24",
      "highlights": [
        {
          "kind": "improved",
          "title": "No prompt about model sources",
          "body": "Overview no longer asks you where model sources are spent. Until Optimus knows what a source costs, it plays safe on its own: threads that pick its models still run, and it moves no other work there, so nothing is spent without someone choosing it. Say what a source is in Settings or in Ask, and Optimus routes work to it too."
        }
      ]
    },
    {
      "version": "1.1.2",
      "date": "2026-12-24",
      "highlights": [
        {
          "kind": "improved",
          "title": "Optimus decides changes itself",
          "body": "A change you or an agent ask for is applied at once and recorded in History, where Undo puts it back. Only deleting a lane or a preset waits for you, with a plain reason and a recommendation. Changes that were waiting from before resolve themselves when Optimus starts: it applies the ones that still make sense and drops the ones that no longer can."
        },
        {
          "kind": "improved",
          "title": "Pages open at once",
          "body": "Each page draws the last view you saw right away, from this browser, and refreshes it in the background with a thin progress bar under the header. If a refresh fails, a line says how old the view is, and Optimus keeps trying. Long thread lists draw their first families first."
        }
      ]
    },
    {
      "version": "1.1.1",
      "date": "2026-12-24",
      "highlights": [
        {
          "kind": "new",
          "title": "Usage resets",
          "body": "Add a usage reset your provider gave you, such as Claude's free reset, with when it expires. Until you use it, Optimus stops pacing that account so work uses the quota instead of saving it, and tells you when to use the reset: when a window is 90% full, or 30 minutes before it expires. It notices on its own when you have used it."
        }
      ]
    },
    {
      "version": "1.1.0",
      "date": "2026-12-23",
      "highlights": [
        {
          "kind": "new",
          "title": "What's New on Overview",
          "body": "After an upgrade, Overview shows what changed in the version you are running. Hide it on this browser, and open the history of earlier versions any time."
        },
        {
          "kind": "new",
          "title": "Report a bug or suggest a feature",
          "body": "A button in the footer opens a short form. You see the exact text before anything leaves, and a warning appears if it looks like it contains a token or password. Opening the GitHub issue page sends the title and text to GitHub in the link, and it is posted publicly only when you press Submit there; Copy and Download send nothing. A report marked private is copy and download only."
        },
        {
          "kind": "new",
          "title": "Screenshots you can cover first",
          "body": "Attach a picture, cover private parts or outline the problem, and save it as a file to attach yourself. Nothing is uploaded."
        }
      ]
    },
    {
      "version": "1.0.1",
      "date": "2026-12-22",
      "highlights": [
        {
          "kind": "fixed",
          "title": "The licence is the real PolyForm Shield 1.0.0",
          "body": "1.0.0 shipped licence text copied from another package. The file is now the unmodified licence, and the in-app Terms match its real terms."
        },
        {
          "kind": "fixed",
          "title": "Daily caps follow the week",
          "body": "An account that reports both a week and a monthly window is now capped per day by the week, not the month."
        }
      ]
    },
    {
      "version": "1.0.0",
      "date": "2026-12-22",
      "highlights": [
        {
          "kind": "new",
          "title": "Open to everyone",
          "body": "Optimus is source-available under the PolyForm Shield License 1.0.0 and listed on Cloudroom's Plugins page."
        },
        {
          "kind": "improved",
          "title": "GitHub Copilot is paced like the other accounts",
          "body": "Its monthly chat-messages window now gets a pace line and a daily cap."
        },
        {
          "kind": "improved",
          "title": "Machines by name",
          "body": "Every page names the machine, with one scannable row per account and the details folded away. The live view says what a thread did and marks each step running, done, failed or stopped."
        },
        {
          "kind": "new",
          "title": "Threads and Machines workspace",
          "body": "Counts and Needs attention first, search across everything, Live and Recorded activity, and a harness-by-machine table."
        },
        {
          "kind": "improved",
          "title": "Ask finds idle threads by name",
          "body": "It asks which one when a name fits several, and shows the change as before and after."
        }
      ]
    }
  ]
};
