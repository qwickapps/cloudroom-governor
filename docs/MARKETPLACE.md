# Publishing Optimus

Optimus is ready to list but **not published**. Nothing here runs on its own; each step below is a
deliberate act by the owner.

## What is already set

| Setting | Where | Value |
| --- | --- | --- |
| Plugin id | `package.json` `name` | `room-plugin-usage-governor` → id `usage-governor` |
| Display name | `room.name` | Optimus |
| Short description (store card, under 140 characters) | `room.description` | Keep every agent busy without hitting your usage limits… |
| Long description (detail page) | `PLUGIN_OVERVIEW.md` | under 4000 characters, no title, https links only |
| Compact icon (sidebar, menus; drawn as a mask in the text color) | `room.branding.icon` | `assets/icon.svg` |
| Store tile, light and dark | `room.branding.logo` | `assets/logo.svg`, `assets/logo-dark.svg` |
| Banner / first screenshot | `assets/banner.png` (1280×640) | made by `python3 scripts/make-banner.py` |
| Store category | `roomMarketplace.category` | `token-usage-and-limits` |
| Publisher, homepage, issues | `author`, `homepage`, `bugs` | QwickApps, this repository |
| In-app footer: version, copyright, terms, privacy, qwickapps.com | `src/ui/brand/brand-info.ts` | shared with Wall-E |

`test/plugin/branding.test.ts` checks all of this on every run (files exist, SVGs carry no script,
lengths and the category are valid, the shown version matches `package.json`).

## Before publishing

1. Make sure https://qwickapps.com/terms, https://qwickapps.com/privacy and
   https://qwickapps.com/contact exist, or change them in `src/ui/brand/brand-info.ts`.
2. Decide the license. `package.json` says `UNLICENSED` (all rights reserved), and `private: true`.
3. Take two or three real screenshots of the Optimus page (Overview, Threads, Ask panel) at
   1280×800 or so, PNG. The store shows up to six.
4. Bump `version` (every publish needs a new one) and update `src/version.ts` to match.

## Way 1: the Cloudroom Plugins page (hosted by Cloudroom)

Sign in to Cloudroom in the app, then run `room-cli plugin publish` in this folder. It builds
`dist/`, packs the folder (under 3 MB) and uploads it. The first account to publish an id owns it.
`room-cli plugin unpublish usage-governor` takes it off the page.

## Way 2: a QwickApps marketplace

`docs/marketplace/marketplace.json` is a draft catalog for a QwickApps marketplace that lists
Optimus (and later Wall-E). To use it: put it at the root of a repository such as
`qwickapps/cloudroom-plugins` with `overview/usage-governor.md` (a copy of `PLUGIN_OVERVIEW.md`),
tag releases `v0.6.0`, `v0.6.1`…, and users add it with
`room-cli marketplace add git:github.com/qwickapps/cloudroom-plugins@main`. Icons and screenshots
must be public https addresses, so the repository has to be public first.
