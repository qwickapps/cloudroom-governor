// Optimus as a QwickApps product: its name, version and tagline, and its mark.
import { VERSION } from '../version.js';
import { ProductMark } from './brand/Brand.js';
import type { ProductInfo } from './brand/brand-info.js';

export const OPTIMUS: ProductInfo = {
  name: 'Optimus',
  version: VERSION,
  tagline: 'Keep every agent busy without hitting your usage limits.',
  repository: 'https://github.com/qwickapps/cloudroom-governor',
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
