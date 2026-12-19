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
  terms: 'https://qwickapps.com/terms',
  privacy: 'https://qwickapps.com/privacy',
  support: 'https://qwickapps.com/contact',
} as const;

/** The plugin a page belongs to. */
export interface ProductInfo {
  /** "Optimus" */
  name: string;
  /** "0.6.0" */
  version: string;
  /** One line on what the plugin gets you. */
  tagline: string;
  /** Where its code and issues live, if public to its users. */
  repository?: string;
}

/** The footer's links, in order. */
export function brandLinks(product: ProductInfo): BrandLink[] {
  const links: BrandLink[] = [
    { label: 'Terms', href: QWICKAPPS.terms },
    { label: 'Privacy', href: QWICKAPPS.privacy },
    { label: 'Support', href: QWICKAPPS.support },
  ];
  if (product.repository) links.push({ label: 'Source', href: product.repository });
  links.push({ label: 'qwickapps.com', href: QWICKAPPS.site });
  return links;
}

/** "© 2026 QwickApps, a Raajkumar Enterprises, LLC company" */
export function copyright(year = new Date().getFullYear()): string {
  return `© ${year} ${QWICKAPPS.name} · ${QWICKAPPS.legalName}`;
}
