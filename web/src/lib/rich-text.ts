/**
 * Tiny, React-only inline renderer for assistant text.
 *
 * Supports **bold** spans and newlines. It returns plain descriptors; the React
 * component maps them to text nodes / <strong> / <br> elements, so no HTML string
 * is ever injected (no dangerouslySetInnerHTML). Unmatched markup stays literal.
 */
export type RichToken =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'break' };

function pushInline(line: string, tokens: RichToken[]): void {
  const bold = /\*\*([^*]+?)\*\*/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = bold.exec(line)) !== null) {
    if (match.index > last) tokens.push({ type: 'text', text: line.slice(last, match.index) });
    tokens.push({ type: 'bold', text: match[1]! });
    last = bold.lastIndex;
  }
  if (last < line.length) tokens.push({ type: 'text', text: line.slice(last) });
}

export function parseRichText(text: string): RichToken[] {
  const tokens: RichToken[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (index > 0) tokens.push({ type: 'break' });
    pushInline(line, tokens);
  });
  return tokens;
}
