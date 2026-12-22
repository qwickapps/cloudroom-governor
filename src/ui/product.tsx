// Optimus as a QwickApps product: its name, version and tagline, and its mark.
import { VERSION } from '../version.js';
import { ProductMark } from './brand/Brand.js';
import type { ProductInfo } from './brand/brand-info.js';
import type { LegalFacts } from './brand/legal.js';

export const OPTIMUS: ProductInfo = {
  name: 'Optimus',
  version: VERSION,
  tagline: 'Keep every agent busy without hitting your usage limits.',
};

/** The gauge on the brand tile (same artwork as assets/logo.svg). */
export function OptimusMark({ size = 28, label }: { size?: number; label?: string }) {
  return (
    <ProductMark size={size} label={label}>
      <path d="M4 16.5a8 8 0 0 1 16 0" strokeOpacity=".4" />
      <path d="M4 16.5a8 8 0 0 1 11.5-7.2" />
      <path d="M12 16.5l3.8-4.8" />
      <circle cx="12" cy="16.5" r="1.3" fill="#fff" stroke="none" />
    </ProductMark>
  );
}

/** What Optimus's terms and privacy policy say about it (drawn by the shared LegalPage). */
export const OPTIMUS_LEGAL: LegalFacts = {
  product: OPTIMUS,
  updated: 'December 22, 2026',
  does: 'Optimus decides when agent threads start and which model they use, and it may stop, restart or move threads to manage usage.',
  stores: `- Thread details it needs to pace work: thread ids and titles, which agent and model each thread uses, its priority and preset, and token counts.
- Usage readings for each provider account Cloudroom reports, including the account's sign-in email where the provider gives one, so accounts on different machines are kept apart.
- Its settings, lanes and presets, and a history of every change with who made it (you, an agent or the command line).
- An event log of what it did and why (a thread held, moved, stopped or restarted).`,
  keeps:
    'Events, usage records and thread details are deleted after the number of days set in Settings ("Keep history for", 14 days unless you change it). The change history is kept until you remove Optimus and its data.',
  askSends: 'a summary of its current state (accounts, usage, threads and settings)',
};
