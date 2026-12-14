import { normalizeKey } from './grouping.js';

interface EbookChoice {
  format: string;
  volumeMatch?: boolean;
  labeled: boolean;
}

// Apply the same preferences to catalog links and indexer releases. Preserve
// provider order (or configured indexer priority) for equally good choices.
export function compareEbookChoices(a: EbookChoice, b: EbookChoice): number {
  return Number(b.format === 'epub') - Number(a.format === 'epub') ||
    Number(Boolean(b.volumeMatch)) - Number(Boolean(a.volumeMatch)) ||
    Number(b.labeled) - Number(a.labeled);
}

interface Listing {
  title: string;
  size?: number;
  source: string;
  provider?: string;
}

// Try an existing job first, or the best new result. When it fails, prefer
// another edition over another indexer's copy of the same release. Equal
// scores retain the original format, volume, language and priority order.
export function* diverseEbookChoices<T extends { row: Listing; tag: string }>(
  choices: T[], existing: ReadonlyMap<string, string>,
  failedProviders: ReadonlySet<string> = new Set(),
) {
  const used = new Set<string>();
  const names = new Set<string>();
  const sizes = new Set<number>();
  const sources = new Set<string>();
  const rows = choices.map(choice => ({ choice, name: normalizeKey(choice.row.title) }));
  for (;;) {
    let next: typeof rows[number] | undefined;
    let best = Infinity;
    for (const entry of rows) {
      const { choice: { tag, row }, name } = entry;
      if (used.has(tag)) continue;
      const provider = row.provider ?? row.source;
      const score = !used.size && existing.has(tag) ? -1 :
        6 * Number(failedProviders.has(provider)) +
        2 * Number(names.has(name)) + 2 * Number(Boolean(row.size && sizes.has(row.size))) +
        Number(sources.has(provider)) - (existing.has(tag) ? 0.5 : 0);
      if (score < best) {
        next = entry;
        best = score;
      }
    }
    if (!next) return;
    const { choice, name } = next;
    used.add(choice.tag);
    names.add(name);
    if (choice.row.size) sizes.add(choice.row.size);
    sources.add(choice.row.provider ?? choice.row.source);
    yield choice;
  }
}
