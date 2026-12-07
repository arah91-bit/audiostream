import type { Edition } from '@audiostream/shared';

export function CatalogAttribution({ editions }: { editions: Edition[] }) {
  if (!editions.some((edition) => Array.isArray(edition.sources) &&
    edition.sources.some((source) => source?.provider === 'audiobookdb'))) {
    return null;
  }
  return (
    <a
      href="https://audiobookdb.org/"
      target="_blank"
      rel="noreferrer"
      className="block w-fit text-xs font-semibold text-[var(--accent)] underline underline-offset-2"
    >
      Metadata from AudiobookDB
    </a>
  );
}
