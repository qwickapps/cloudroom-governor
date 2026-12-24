// The structured changelog (what the What's New card shows). changelog.json is the source the release check reads; a test pins this copy to it, so the
// app never has to import JSON.
import type { Changelog } from './vendor/shared-plugin/whats-new/changelog.js';

export const CHANGELOG: Changelog = {
  "plugin": "usage-governor",
  "entries": [
    {
      "version": "1.1.1",
      "date": "2026-12-24",
      "highlights": [
        {
          "kind": "new",
          "title": "Ask which permission mode each lane starts work in",
          "body": "A caller can now add its request to presets.list: the mode it wants (or flexible), its parent's mode and the modes its launcher allows. Optimus then says, for each lane, which mode its harness would start in and whether it has room for an agent's work, and names the first lane that can start, or why none can. Full is offered only when the parent and the launcher both allow it; a mode asked for by name is kept or refused, never swapped. Nothing changes for a caller that sends no request, and nothing in Optimus starts a thread differently yet."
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
