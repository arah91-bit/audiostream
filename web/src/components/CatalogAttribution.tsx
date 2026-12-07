import type { Edition } from '@audiostream/shared';

const credits = {
  audnexus: { url: 'https://audnex.us/', label: 'Metadata from Audnexus' },
  audiobookdb: { url: 'https://audiobookdb.org/', label: 'Metadata from AudiobookDB' },
  hardcover: { url: 'https://hardcover.app/', label: 'Metadata from Hardcover' },
  librivox: { url: 'https://librivox.org/', label: 'Recording from LibriVox' },
};

export function CatalogAttribution({ editions }: { editions: Edition[] }) {
  return Object.entries(credits).map(([provider, credit]) =>
    editions.some((edition) => Array.isArray(edition.sources) &&
      edition.sources.some((source) => source?.provider === provider)) && (
      <a
        key={provider}
        href={credit.url}
        target="_blank"
        rel="noreferrer"
        className="block w-fit text-xs font-semibold text-[var(--accent)] underline underline-offset-2"
      >
        {credit.label}
      </a>
    ));
}
