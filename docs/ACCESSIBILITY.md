# Accessibility checks

Every Optimus page has to meet WCAG 2.1 AA in light and dark mode. Three checks enforce it, and the
same setup is meant for every QwickApps Cloudroom plugin (Wall-E, Messenger, Optimus).

## 1. Theme contrast (unit test, runs everywhere)

`test/a11y/contrast.test.ts` reads the `--op-*` tokens from both theme blocks in `app.css` and checks
each pairing the pages draw: 4.5:1 for text (body, secondary, muted, links, status colours, text on
the accent), 3:1 for icons and the borders of inputs and switches. It also fails if a rule sets a
text colour outside the token blocks, since a fixed colour skips one of the themes.

## 2. axe on every page (jsdom, runs everywhere)

`test/app/pages.test.tsx` → *accessibility (axe, WCAG 2.1 AA)* renders each page (overview, a
thread, presets, the model picker, Ask, settings, history, logs, terms) with the real plugin
server behind it, in light and dark, and runs axe-core with the `wcag2a`, `wcag2aa`, `wcag21a`
and `wcag21aa` tags. jsdom has no layout, so axe's colour-contrast rule is left to checks 1 and 3.

## 3. axe in Chromium (CI)

With `A11Y_SNAPSHOT_DIR` set, check 2 saves each rendered page with its styles.
`test/e2e/a11y.e2e.mjs` opens them in Chromium (Playwright) at desktop and phone widths and runs
axe again with contrast on, where colours and layout are real. CI runs it as the
*accessibility* job.

```bash
npm run a11y                              # checks 2 and 3 locally
npx playwright install chromium           # once, for check 3
```

The page list includes Machines (normal and offline), a folded thread family, presets checked on
one machine with the editor open, and both confirmation dialogs.

## Rules that keep pages passing

- Every colour comes from a theme token; no fixed colours in rules.
- Provider logos are drawn by Cloudroom (`experimental_ProviderIcon`), as a mask in the text colour,
  never as an `<img>`: a black logo on a dark page fails contrast.
- Every list, dialog, tab list and input has a name; a tab list holds only tabs.
