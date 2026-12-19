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
  // One pair of legal pages for every QwickApps Cloudroom plugin (drafts in docs/legal/).
  terms: 'https://qwickapps.com/pages/cloudroom-plugins-terms',
  privacy: 'https://qwickapps.com/pages/cloudroom-plugins-privacy',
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

/** The footer's links, in order. */
// The plugins are closed source under a private licence: no source or issue tracker link.
export function brandLinks(): BrandLink[] {
  return [
    { label: 'Terms', href: QWICKAPPS.terms },
    { label: 'Privacy', href: QWICKAPPS.privacy },
    { label: 'Contact', href: QWICKAPPS.contact },
    { label: 'qwickapps.com', href: QWICKAPPS.site },
  ];
}

/** "© 2026 QwickApps, a Raajkumar Enterprises, LLC company" */
export function copyright(year = new Date().getFullYear()): string {
  return `© ${year} ${QWICKAPPS.name} · ${QWICKAPPS.legalName}`;
}
