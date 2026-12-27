# Vendored: QwickApps shared plugin components

A pinned copy of the small part of QwickApps's shared plugin components that Optimus uses: the What's New card and the feedback widget.
These files are QwickApps's own code, included here under this repository's licence (PolyForm Shield License 1.0.0).

- Source pin: commit `d02a27d664dcd29c1ab29f41cbe494f347b35ab5` of QwickApps's internal shared components repository (not published).
- Copied: `whats-new/` (WhatsNew.tsx, changelog.ts, state.ts, whats-new.css) and `feedback/` (FeedbackWidget.tsx, ScreenshotEditor.tsx, draft.ts, image.ts, feedback.css), and `scripts/vendor-shared-plugin/` (the release check, plain JavaScript).
- Changes: import paths ending in `.ts` or `.tsx` end in `.js` (this repository's convention), and the shared package's name is removed from comments and messages in the release check. Local exception below.
- Local exception (#111, 2026-12-27): `WhatsNew.tsx` and `whats-new.css`: the card hides the entry version in the landing card because its heading already names the version. The date stays visible without a leading separator; release history retains its versions and dates. While the card is visible, history omits that same entry to avoid repeating its notes; dismissing the card restores the installed entry in history. Older entries show only version, date and highlight titles; the installed entry retains bodies. Optional `changelogUrl` adds one full-history link, set by Optimus to the GitHub main-branch CHANGELOG.md. Highlight headings clamp to two lines with full titles retained in the DOM and title attribute. Port these changes to the shared base before the next refresh. Regression: `test/app/whats-new.test.tsx`.
- Do not edit these files here: change them at the source and copy them again, then update the commit above.
- Rollback: remove this directory and `src/ui/Adoption.tsx`, and the two places that use it (Overview and the footer in `app.tsx`).
