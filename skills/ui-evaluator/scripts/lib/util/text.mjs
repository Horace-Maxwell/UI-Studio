// Text helpers shared by lint, findings identity and report language checks.

export function collapseWs(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/** Normalise a markup/text snippet for identity hashing: drop volatile ids, numbers in classes, whitespace. */
export function normalizeSnippet(s) {
  return collapseWs(s)
    .replace(/\s(data-[\w-]+|id|key|style)="[^"]*"/g, '')
    .replace(/\b(css|sc|jsx|svelte|emotion|tw)-[a-z0-9]{4,}\b/gi, '$1-#')
    .replace(/\b[a-f0-9]{8,}\b/gi, '#')
    .slice(0, 300)
    .toLowerCase();
}

/** Normalise a CSS selector for identity: remove nth-child indices, hashed class names. */
export function normalizeSelector(sel) {
  return collapseWs(sel)
    .replace(/:nth-(child|of-type)\(\d+\)/g, '')
    .replace(/\.(css|sc|jsx|svelte|emotion)-[a-z0-9]+/gi, '')
    .replace(/\.[a-zA-Z0-9_-]*__[a-zA-Z0-9_-]*--?[a-zA-Z0-9]{5,}/g, '')
    .replace(/\s*>\s*/g, '>')
    .toLowerCase();
}

const CJK_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/u;
export function hasCjk(s) {
  return CJK_RE.test(String(s || ''));
}

export function words(s) {
  return String(s || '').match(/[\p{Letter}\p{Number}'’-]+/gu) || [];
}

export function truncate(s, n = 120) {
  const t = collapseWs(s);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}
