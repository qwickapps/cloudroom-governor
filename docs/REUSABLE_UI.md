# Pieces other QwickApps plugins can reuse

Wall-E (qwickapps/cloudroom-cleaner) and later plugins can copy these folders as they are. Neither
knows anything about Optimus.

## Ask panel: `src/ui/ask/`

`AskDock.tsx` and `ask-dock.css`. A floating "Ask …" button on every page, and a side panel (a
sheet on a phone) with the conversation. Cmd/Ctrl+K opens and closes it, Escape closes it, and the
conversation is kept for the browser session.

```tsx
import { AskDock, AskLauncher } from './src/ui/ask/AskDock.js';
import './src/ui/ask/ask-dock.css';

<AskDock
  title="Ask Wall-E"
  subtitle="Machines, repos and what is being cleaned"
  storageKey="walle.ask"
  prompts={['What did you clean today?', 'Which repos have stale branches?']}
  send={(text, history) => rpc.call('ask', { text, history })}
  renderExtra={(extra, update) => <MyProposalCard extra={extra} onChange={update} />}
  open={open}
  onOpenChange={setOpen}
/>
<AskLauncher label="Ask Wall-E" onOpen={() => setOpen(true)} hidden={open} />
```

Put the page and the dock side by side in a flex row (Optimus uses `.op-shell` and
`.op-shell-main`). Nothing is fixed to the window: pick `layout` ('docked', 'overlay' or 'sheet')
from the panel's measured width with `usePanelBox` in `src/ui/shared.tsx`, and set `--ask-view-h`
and `--ask-panel-w` on an ancestor (see `OpRoot` in `app.tsx`). Pass `shortcutScope` (a ref to
your root) for ⌘K, and leave it out inside Cloudroom's settings page. Use `prefill` for text from a
link; never auto-send it. Wall-E carries the same copy (docs/SHARED_UI_FIXES.md there). Theme it with `--ask-*`
variables; each falls back to `--op-*`, so set either.

## Brand: `src/ui/brand/`

`brand-info.ts` holds the QwickApps name, legal line, tagline and links (terms, privacy, contact,
qwickapps.com) in one place. `Brand.tsx` has:

- `ProductMark`: the rounded gradient tile; pass your glyph's paths on a 24×24 grid.
- `ProductHeader`: mark, name, version chip, "by QwickApps" and tagline, for the top of a plugin's
  section in Cloudroom's settings.
- `BrandFooter`: version, tagline, copyright, Terms and Privacy (`onLegal` opens your own page),
  Contact and qwickapps.com. Use `compact` inside settings.
- `legal.ts` and `LegalPage.tsx`: the terms of use and privacy policy, shared text with your
  plugin's own facts (`LegalFacts`: what it does, what it stores, how long, what Ask sends). Show
  `LegalPage` on a `terms` / `privacy` route of your panel; see `OPTIMUS_LEGAL` in
  `src/ui/product.tsx`.

Describe the product once, as Optimus does in `src/ui/product.tsx`, and keep `src/version.ts`
equal to `package.json` (a test checks it). Theme with `--brand-*` variables, which fall back to
`--op-*`.

## Store assets

`assets/icon.svg` (compact, drawn as a mask in the text color), `assets/logo.svg` and
`assets/logo-dark.svg` (store tile), and `scripts/make-banner.py` (draws the 1280×640 banner with
Pillow and the Inter font; change the texts and the card rows). `docs/MARKETPLACE.md` lists every
store setting, and `test/plugin/branding.test.tsx` checks them.
