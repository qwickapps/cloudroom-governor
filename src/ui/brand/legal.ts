// The terms of use and privacy policy for QwickApps Cloudroom plugins, shipped inside each plugin
// so they are there offline and match the version installed. Shared with Wall-E: each plugin
// passes its own name, what it does and what it stores; the rest is common.
//
// Text is a small subset of Markdown that LegalPage draws: "## " and "### " headings, "- " list
// items, **bold**, and paragraphs separated by a blank line. https links are made clickable.

import { QWICKAPPS, type ProductInfo } from './brand-info.js';

/** What a plugin says about itself in its legal pages. */
export interface LegalFacts {
  product: ProductInfo;
  /** When this text last changed, as people read it: "December 19, 2026". */
  updated: string;
  /** One or two sentences: what the plugin does on the user's systems. */
  does: string;
  /** "- " lines: what the plugin stores. */
  stores: string;
  /** How long it keeps it, and how to remove it. */
  keeps: string;
  /** What it sends to its Ask model, in a sentence. */
  askSends: string;
}

export const LEGAL_TITLES = { terms: 'Terms of Use', privacy: 'Privacy Policy' } as const;

export function termsText(f: LegalFacts): string {
  const n = f.product.name;
  return `Last updated: ${f.updated}. These terms cover ${n} ${f.product.version} and later versions until they change.

These terms are an agreement between you and ${QWICKAPPS.legalName}, doing business as ${QWICKAPPS.name} ("${QWICKAPPS.name}", "we"), for ${n} and the other Cloudroom plugins ${QWICKAPPS.name} makes (the "Plugins"). By installing or using a Plugin you agree to these terms. If you use a Plugin for an organisation, you agree for that organisation.

## 1. Licence

${n} is licensed under the **PolyForm Shield License 1.0.0** (SPDX: PolyForm-Shield-1.0.0). Its full text comes with ${n} in LICENSE-POLYFORM-SHIELD.txt, ${QWICKAPPS.name}'s notes on what competing means for ${n} (notes, not part of the licence) in LICENSE-NOTES.md, and LICENSE sums it up. In short: you may use, copy and change ${n} for any purpose except to provide a product that competes with ${n}, or with a product ${QWICKAPPS.name} or its affiliates provide using ${n}, and anyone you give a copy to must also get the licence text and its notices. The first time you are told of a violation in writing, your licences continue if you fully comply and put it right within 32 days; otherwise they end. The licence text decides. Each other Plugin comes with its own licence.

If your use might compete, or you need other terms, write to legal@qwickapps.com. Where these terms and a Plugin's licence differ about what you may do with its code, the licence decides; these terms cover the rest: how the Plugins work for you, your part, and our liability.

## 2. Price

The Plugins are offered free of charge unless their listing says otherwise. If we start charging for a Plugin, we will say so before you are charged, and you can stop using it.

## 3. What ${n} does, and your part

${f.does} You choose its settings and remain responsible for:

- your Cloudroom, your machines, your repositories and your data, including backups;
- your accounts with AI providers and other services, their limits and charges, and following their terms;
- reviewing changes before you approve them, where a Plugin asks for your OK.

The Plugins help, but they cannot guarantee any result: for example that a usage limit will not be reached, that work will not be delayed or interrupted, or that a clean-up removes everything you intend and nothing else.

## 4. Other services

The Plugins run inside Cloudroom and work with services ${QWICKAPPS.name} does not control, such as AI model providers and GitHub. Those services are governed by their own terms, and ${QWICKAPPS.name} is not responsible for them.

## 5. Updates and support

We may update, change or stop offering a Plugin at any time. We are not obliged to provide support, but you can reach us at ${QWICKAPPS.contact}.

## 6. Privacy

The Plugins keep their data in your Cloudroom and send nothing to ${QWICKAPPS.name}. The Privacy Policy, beside these terms in the Plugin, says what is stored.

## 7. No warranty

THE PLUGINS ARE PROVIDED "AS IS" AND "AS AVAILABLE", WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NON-INFRINGEMENT.

## 8. Limitation of liability

TO THE EXTENT THE LAW ALLOWS, ${QWICKAPPS.name.toUpperCase()} WILL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL OR PUNITIVE DAMAGES, OR FOR LOST PROFITS, DATA, USAGE CREDITS OR GOODWILL, ARISING FROM YOUR USE OF THE PLUGINS. ${QWICKAPPS.name.toUpperCase()}'S TOTAL LIABILITY FOR ANY CLAIM ABOUT THE PLUGINS IS LIMITED TO THE GREATER OF THE AMOUNT YOU PAID FOR THEM IN THE 12 MONTHS BEFORE THE CLAIM AND US$50.

## 9. Ending these terms

You can stop at any time by removing the Plugins. A Plugin's licence ends only as that licence says (for ${n}, its Violations and Patent Defense sections). Sections 7, 8 and 10 continue after you stop.

## 10. General

These terms are governed by the laws of the Commonwealth of Massachusetts, USA, without regard to its conflict-of-law rules, and disputes go to the state or federal courts located there. If a part of these terms can't be enforced, the rest still applies. A new version of a Plugin may come with new terms; using it after an update means you accept them.

## Contact

${QWICKAPPS.contact}`;
}

export function privacyText(f: LegalFacts): string {
  const n = f.product.name;
  return `Last updated: ${f.updated}. This policy covers ${n} ${f.product.version}, made by ${QWICKAPPS.name}, a business name of ${QWICKAPPS.legalName} ("${QWICKAPPS.name}", "we").

## The short version

${n} runs inside your own Cloudroom, on machines you control. ${QWICKAPPS.name} does not run a server for it, does not receive your data, and does not track how you use it. What ${n} stores stays in your Cloudroom.

## What ${n} stores, and where

${n} keeps its data in its own database in your Cloudroom's plugin storage, on your server. Nothing is sent to ${QWICKAPPS.name}. It stores:

${f.stores}

${f.keeps}

## What leaves your Cloudroom

- **Ask.** When you use Ask, ${n} sends your question and ${f.askSends} to the AI model you chose, through Cloudroom. That provider handles it under its own terms and privacy policy. ${QWICKAPPS.name} does not see it.
- **Your providers.** ${n} acts through Cloudroom on the providers and services you connected. Those services handle that activity under their own terms.
- **Nothing else.** ${n} has no analytics, crash reporting, advertising or tracking, and does not contact ${QWICKAPPS.name}.

## Your choices

- Ask is optional; ${n} works without it.
- Removing ${n} and its data in Cloudroom deletes what it stored.

## Children

${n} is a tool for running software agents and is not meant for children under 13.

## Changes

A new version of ${n} may come with a new policy, dated above.

## Contact

Questions about this policy: ${QWICKAPPS.contact}`;
}
