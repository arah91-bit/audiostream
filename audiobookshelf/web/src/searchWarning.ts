import type { SearchCatalogResponse } from '@audiostream/shared';

export function searchWarning({ unavailable }: SearchCatalogResponse) {
  if (!unavailable?.length) return null;
  if (unavailable.includes('library') && unavailable.includes('catalog')) {
    return 'Search is unavailable for your library and the main catalog.';
  }
  if (unavailable.includes('library')) return 'Library unavailable. Ownership may be incomplete.';
  if (unavailable.includes('catalog')) return 'Catalog unavailable. Showing available matches only.';
  return 'Some search sources are unavailable.';
}
