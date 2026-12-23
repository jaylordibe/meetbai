/** Compares wording while ignoring case, spacing and typographic quotes. */
export function simplifyText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

export function containsQuote(body: string, quote: string): boolean {
  const wanted = simplifyText(quote);
  return wanted !== '' && simplifyText(body).includes(wanted);
}

const FILLER = new Set(['a', 'an', 'the', 'to', 'will', 'shall', 'of', 'that', 'this', 'and', 'by', 'is', 'be']);

/**
 * Two records are the same only when every meaningful word matches. A duplicate costs the operator a
 * moment; merging "budget for finance" into "budget for marketing" would lose a commitment.
 */
export function sameMeaning(first: string, second: string): boolean {
  const words = (text: string) =>
    [...new Set(simplifyText(text).split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '' && !FILLER.has(word)))].sort().join(' ');
  return words(first) === words(second);
}
