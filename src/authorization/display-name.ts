/** Display names are compared, never trusted as identity: anyone can type any name. */
export function normalizeDisplayName(displayName: string): string {
  return displayName.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}
