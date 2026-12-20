# One layout for QwickApps Cloudroom plugins

Optimus and Wall-E look and behave the same in these places. Copy the shared files as they are
(`src/ui/ask/`, `src/ui/brand/`, the panel measuring in `src/ui/shared.tsx`), and match the rest.

1. **Section in Cloudroom's plugin settings.** Only the plugin's own section: no settings
   descriptors, so Cloudroom adds no generated form above it. The section opens with a hero card:
   `ProductHeader` (mark, name, version, "by QwickApps", tagline, one line on what the sidebar page
   has) and, on the right, a status line (what happens to changes; "Saved" after one) and an
   **Open <plugin>** button. It ends with `BrandFooter compact`, and has the Ask button
   (no ⌘K there).
2. **Sidebar page.** Header with mark and name, tabs (they wrap on a phone-sized panel), a live
   badge and the one Ask button, all in the sticky header. Ends with `BrandFooter`. `OpRoot`-style root measures the panel and sets
   `data-layout` (phone, tablet, desktop) and `--ask-view-h` / `--ask-panel-w`; nothing is fixed
   to the window and no `@media` depends on it.
3. **Ask.** `AskDock` and `AskLauncher`: docked beside the page on a wide panel, over it when
   mid-size, a modal sheet on a phone-sized one. ⌘K only inside the plugin. Links prefill, never
   send.
4. **Footer.** Version, tagline, copyright, **Terms** and **Privacy** (pages inside the plugin),
   Contact (qwickapps.com/pages/contact) and qwickapps.com. No source link. It takes its
   panel's full width.
5. **Terms and privacy.** `legal.ts` text with the plugin's own `LegalFacts`, drawn by
   `LegalPage` on the panel's `terms` and `privacy` routes, with a way back.
6. **Writes.** Every rpc that changes something, and Ask, refuses another plugin as caller.
7. **Database.** Never edit or reorder a shipped migration; Cloudroom refuses the build. Keep a
   fixture of shipped statements and a test that upgrades over each installed build.
