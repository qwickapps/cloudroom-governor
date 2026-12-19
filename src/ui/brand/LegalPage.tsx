// Draws a plugin's terms or privacy policy (legal.ts) as a readable page. Shared with Wall-E.

import { Fragment, type ReactNode } from 'react';
import { copyright, type LegalDoc } from './brand-info.js';
import { LEGAL_TITLES, privacyText, termsText, type LegalFacts } from './legal.js';

/** **bold** and https links inside a line. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|(https:\/\/[^\s)]+[^\s).,;])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={m.index}>{m[1]}</strong>);
    else
      out.push(
        <a key={m.index} href={m[2]} target="_blank" rel="noopener noreferrer">
          {m[2]}
        </a>,
      );
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The small Markdown subset legal.ts uses. */
export function renderLegal(text: string): ReactNode[] {
  return text.split(/\n{2,}/).map((block, i) => {
    const b = block.trim();
    if (b.startsWith('### ')) return <h3 key={i}>{inline(b.slice(4))}</h3>;
    if (b.startsWith('## ')) return <h2 key={i}>{inline(b.slice(3))}</h2>;
    if (b.startsWith('- '))
      return (
        <ul key={i}>
          {b.split(/\n(?=- )/).map((li, j) => (
            <li key={j}>{inline(li.replace(/^- /, ''))}</li>
          ))}
        </ul>
      );
    return <p key={i}>{inline(b)}</p>;
  });
}

export function legalText(doc: LegalDoc, facts: LegalFacts): string {
  return doc === 'terms' ? termsText(facts) : privacyText(facts);
}

/** A full page: title, the text, and a way back. */
export function LegalPage({ doc, facts, onBack, onOther }: { doc: LegalDoc; facts: LegalFacts; onBack: () => void; onOther: (doc: LegalDoc) => void }) {
  const other: LegalDoc = doc === 'terms' ? 'privacy' : 'terms';
  return (
    <article className="qa-legal" aria-labelledby="qa-legal-title">
      <button type="button" className="qa-legal-back" onClick={onBack}>
        ← Back to {facts.product.name}
      </button>
      <h1 id="qa-legal-title">
        {facts.product.name} {LEGAL_TITLES[doc]}
      </h1>
      {renderLegal(legalText(doc, facts)).map((n, i) => (
        <Fragment key={i}>{n}</Fragment>
      ))}
      <p className="qa-legal-foot">
        {copyright()} ·{' '}
        <button type="button" className="qa-link-btn" onClick={() => onOther(other)}>
          {LEGAL_TITLES[other]}
        </button>
      </p>
    </article>
  );
}
