// QwickApps branding shared by every Cloudroom plugin QwickApps makes (Optimus, Wall-E…).
// One place for the company name, the legal line and the links, so a change lands everywhere.

export interface BrandLink {
  label: string;
  href: string;
}

export const QWICKAPPS = {
  name: 'QwickApps',
  legalName: 'Raajkumar Enterprises, LLC',
  tagline: 'AI-first software engineering with human governance',
  site: 'https://qwickapps.com',
  contact: 'https://qwickapps.com/pages/contact',
} as const;

/** The plugin a page belongs to. */
export interface ProductInfo {
  /** "Optimus" */
  name: string;
  /** "0.6.0" */
  version: string;
  /** One line on what the plugin gets you. */
  tagline: string;
}

/** The terms and the privacy policy ship inside each plugin (legal.ts), not on a website. */
export type LegalDoc = 'terms' | 'privacy';

/** An outside link of the footer. */
// The plugins are source-available under PolyForm Shield 1.0.0; their repository is private, so the
// footer links only to QwickApps.
export function brandLinks(): BrandLink[] {
  return [
    { label: 'Contact', href: QWICKAPPS.contact },
    { label: 'qwickapps.com', href: QWICKAPPS.site },
  ];
}

/** "© 2026 QwickApps · Raajkumar Enterprises, LLC" */
export function copyright(year = new Date().getFullYear()): string {
  return `© ${year} ${QWICKAPPS.name} · ${QWICKAPPS.legalName}`;
}
