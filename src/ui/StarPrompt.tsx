import { useSyncExternalStore } from 'react';
import { dismissStar, markStarClicked, onStar, optOutOfStar, STAR_REPO_URL, starOffered } from './star.js';
import './star.css';

/** The one-time, dismissible "Star on GitHub" offer. A plain link to the official repository: Optimus does not star anything itself and calls nothing. */
export function StarPrompt() {
  const offered = useSyncExternalStore(onStar, starOffered, () => false);
  if (!offered) return null;
  return (
    <aside className="op-star" role="region" aria-label="Star Optimus on GitHub">
      <p className="op-star-text">That worked. If Optimus is useful to you, a star on GitHub helps others find it. This is shown once.</p>
      <div className="op-star-actions">
        <a className="op-btn op-btn-primary" href={STAR_REPO_URL} target="_blank" rel="noopener noreferrer" onClick={() => markStarClicked()}>
          Star on GitHub
        </a>
        <button type="button" className="op-btn" onClick={dismissStar}>
          Not now
        </button>
        <button type="button" className="op-link" onClick={optOutOfStar}>
          Don&apos;t ask again
        </button>
      </div>
    </aside>
  );
}
