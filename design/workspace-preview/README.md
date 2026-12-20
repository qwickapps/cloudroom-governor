# Optimus workspace preview · issue #19

Open index.html directly in a browser. Everything runs locally. The sample family, account capacity and model catalogs are fixtures. Ask answers two kinds of questions against those fixtures: why the selected thread is waiting and which machine can run a model. Reload to restore the sample queue.

The baseline HTML files capture the 0.6.10 Threads page at db0c667 with anonymized fixtures. The browser check supplies the inherited system font and panel width. Preview 2 uses the same five thread titles and adds a two-machine catalog. Its gateway entry illustrates how a registered LiteLLM provider would appear.

From the repository root, using its installed dependencies and Google Chrome:

```sh
node design/workspace-preview/build.mjs
node design/workspace-preview/check.mjs
```

The check writes before, after, contextual Ask, collapsed and expanded family, Archive confirmation and Delete confirmation PNGs at 1280 × 900 and 390 × 844 in both themes. It checks keyboard navigation, search expansion and restoration, composer prefill, focus restoration and the descendant scope of both confirmation dialogs. It cancels both dialogs. Axe runs WCAG 2.0 and 2.1 A/AA rules on the workspace, Ask, machine catalog and both dialogs.
