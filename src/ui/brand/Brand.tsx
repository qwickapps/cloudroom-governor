// Reusable QwickApps brand pieces for Cloudroom plugins: the product mark, a small product
// header for settings sections, and the footer with version, copyright and links. Styles are
// in brand.css, themed by --brand-* variables that fall back to the plugin's own (--op-*), so
// Wall-E can use them by setting its own variables.

import type { ReactNode } from 'react';
import { brandLinks, copyright, QWICKAPPS, type LegalDoc, type ProductInfo } from './brand-info.js';
import { QWICK_ICON } from './qwick-icon.js';

/** "AI-first …" stays as is (an acronym); "Software …" becomes "software …". */
export function lowerFirst(s: string): string {
  return /^[A-Z]{2}/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1);
}

/** The rounded product tile. Pass the glyph (paths on a 24×24 grid, drawn in white). */
export function ProductMark({ size = 28, children, label }: { size?: number; children: ReactNode; label?: string }) {
  return (
    <span
      className="qa-mark"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.24) }}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <svg
        width={Math.round(size * 0.7)}
        height={Math.round(size * 0.7)}
        viewBox="0 0 24 24"
        fill="none"
        stroke="#fff"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
    </span>
  );
}

/**
 * The QwickApps company icon (the genuine one, from qwickapps/react-framework): its two brand paths
 * on a dark tile, which --brand-qwick-tile and --brand-qwick-outline set per theme.
 */
export function QwickAppsIcon({ size = 16, label = QWICKAPPS.name }: { size?: number; label?: string | null }) {
  return (
    <svg
      className="qa-qwick"
      width={size}
      height={size}
      viewBox={QWICK_ICON.viewBox}
      role={label ? 'img' : undefined}
      aria-label={label ?? undefined}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <rect className="qa-qwick-tile" x="3" y="3" width="219" height="219" rx={QWICK_ICON.radius} />
      {QWICK_ICON.paths.map((p) => (
        <path key={p.fill} fill={p.fill} d={p.d} />
      ))}
    </svg>
  );
}

/** A short header for a plugin's section in Cloudroom's settings: mark, name, version, tagline. */
export function ProductHeader({ product, mark, children }: { product: ProductInfo; mark: ReactNode; children?: ReactNode }) {
  return (
    <div className="qa-product">
      {mark}
      <div className="qa-product-text">
        <div className="qa-product-name">
          {product.name}
          <span className="qa-version" title={`Version ${product.version}`}>
            v{product.version}
          </span>
          <span className="qa-by">by {QWICKAPPS.name}</span>
        </div>
        <div className="qa-product-tagline">{product.tagline}</div>
        {children}
      </div>
    </div>
  );
}

/**
 * The footer every QwickApps plugin page ends with. Terms and Privacy open the plugin's own pages
 * (onLegal); Contact and qwickapps.com open in the browser.
 */
export function BrandFooter({ product, compact = false, onLegal }: { product: ProductInfo; compact?: boolean; onLegal: (doc: LegalDoc) => void }) {
  return (
    <footer className={`qa-footer${compact ? ' qa-footer-compact' : ''}`} aria-label={`About ${product.name}`}>
      <div className="qa-footer-row">
        <span className="qa-footer-product">
          <strong>{product.name}</strong> <span className="qa-version">v{product.version}</span>
          {!compact && <span className="qa-footer-tagline"> · {product.tagline}</span>}
        </span>
        <nav className="qa-footer-links" aria-label={`${product.name} and QwickApps links`}>
          <button type="button" className="qa-link-btn" onClick={() => onLegal('terms')}>
            Terms
          </button>
          <button type="button" className="qa-link-btn" onClick={() => onLegal('privacy')}>
            Privacy
          </button>
          {brandLinks().map((l) => (
            <a key={l.label} href={l.href} target="_blank" rel="noopener noreferrer">
              {l.label}
            </a>
          ))}
        </nav>
      </div>
      <div className="qa-footer-row qa-footer-legal">
        <span className="qa-footer-copy">
          <QwickAppsIcon size={16} />
          {copyright()}
        </span>
        <a className="qa-footer-made" href={QWICKAPPS.site} target="_blank" rel="noopener noreferrer">
          Made by {QWICKAPPS.name}, {lowerFirst(QWICKAPPS.tagline)}
        </a>
      </div>
    </footer>
  );
}
