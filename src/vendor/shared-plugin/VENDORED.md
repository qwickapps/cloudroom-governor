# Vendored: QwickApps shared plugin components

A pinned copy of the small part of QwickApps's shared plugin components that Optimus uses: the What's New card and the feedback widget.
These files are QwickApps's own code, included here under this repository's licence (PolyForm Shield License 1.0.0).

- Source pin: commit `c635dc98f69b0b454af69fa6069c4f85987c7966` of QwickApps's internal shared components repository (not published).
- Copied: `whats-new/` (WhatsNew.tsx, changelog.ts, state.ts, whats-new.css) and `feedback/` (FeedbackWidget.tsx, ScreenshotEditor.tsx, draft.ts, image.ts, feedback.css), and `scripts/vendor-shared-plugin/` (the release check, plain JavaScript).
- Changes: import paths ending in `.ts` or `.tsx` end in `.js` (this repository's convention), and the shared package's name is removed from comments and messages in the release check. Nothing else is edited.
- Do not edit these files here: change them at the source and copy them again, then update the commit above.
- Rollback: remove this directory and `src/ui/Adoption.tsx`, and the two places that use it (Overview and the footer in `app.tsx`).
