# Publishing Optimus

Optimus is ready to list but **not published**. Nothing here runs on its own; each step below is a
deliberate act by the owner.

## Licence

PolyForm Shield 1.0.0 (SPDX `PolyForm-Shield-1.0.0`), as QwickApps's public packages are
(qwickapps/cms, qwickapps/server, qwickapps/react-framework). `LICENSE` sums it up and names
Optimus and Raajkumar Enterprises, LLC, doing business as QwickApps; `LICENSE-POLYFORM-SHIELD.txt`
is the canonical text of qwickapps/cms, unchanged; `LICENSE-NOTES.md` holds the notes on what competing with Optimus means (notes, not part of the licence). Both ship
in the package. `package.json` names the licence, the author (`QwickApps <legal@qwickapps.com>`),
the repository and its issues, and stays `private: true`: the repository is private, so those
links open only for people with access, and nothing is published from here.

The plugin runs on the user's own Cloudroom, so its code is on their machine and readable. The
licence allows use and changes for any purpose that does not compete with QwickApps.

## What is already set

| Setting | Where | Value |
| --- | --- | --- |
| Plugin id | `package.json` `name` | `room-plugin-usage-governor` → id `usage-governor` |
| Display name | `room.name` | Optimus |
| Short description (store card, under 140 characters) | `room.description` | Keep every agent busy without hitting your usage limits… |
| Long description (detail page) | `PLUGIN_OVERVIEW.md` | under 4000 characters, no title, https links only |
| Compact icon (sidebar, menus; drawn as a mask in the text color) | `room.branding.icon` | `assets/icon.svg` |
| QwickApps company icon (declared, for attribution) | `room.branding.experimental_icons.qwickapps` | `assets/qwickapps-icon.svg` (dark theme: `assets/qwickapps-icon-dark.svg`) |
| Store tile, light and dark | `room.branding.logo` | `assets/logo.svg`, `assets/logo-dark.svg` |
| Banner / first screenshot | `assets/banner.png` (1280×640) | made by `python3 scripts/make-banner.py` |
| Store category | `roomMarketplace.category` | `token-usage-and-limits` |
| Publisher and homepage | `author`, `homepage` | QwickApps, https://qwickapps.com |
| In-app footer: version, copyright, terms and privacy (pages inside the plugin), contact, qwickapps.com | `src/ui/brand/` | shared with Wall-E |

`test/plugin/branding.test.tsx` checks all of this on every run.

## Before publishing

1. Read the terms of use and privacy policy that ship inside Optimus (Terms and Privacy in the
   footer; text in `src/ui/brand/legal.ts`, Optimus's facts in `src/ui/product.tsx`), and have
   counsel check them. Change the date in `OPTIMUS_LEGAL` whenever the text changes.
2. Take two or three real screenshots of the Optimus page (Overview, Threads, Ask panel), PNG.
3. Bump `version` (every publish needs a new one) and update `src/version.ts` to match.

## Publishing

Sign in to Cloudroom in the app, then run `room-cli plugin publish` in this folder. Cloudroom
hosts the package itself, so no public repository is needed. It builds `dist/`, packs the folder
(under 3 MB) and uploads it. The first account to publish an id owns it.
`room-cli plugin unpublish usage-governor` takes it off the page.

A separate QwickApps marketplace (a `marketplace.json` listing git or npm sources) would need the
code in a public repository or a public npm package, so it doesn't fit a closed-source plugin.
