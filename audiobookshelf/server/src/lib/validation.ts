import type { CatalogBook, Edition } from '@audiostream/shared';

export function isValidEdition(value: unknown): value is Edition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const e = value as Record<string, unknown>;
  return typeof e.primaryAsin === 'string' && Array.isArray(e.asins);
}

/**
 * Validates that an unknown payload has the minimum required CatalogBook shape.
 */
export function isValidCatalogBook(value: unknown): value is CatalogBook {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const b = value as Record<string, unknown>;
  return (
    typeof b.id === 'string' &&
    b.id.trim().length > 0 &&
    typeof b.title === 'string' &&
    b.title.trim().length > 0 &&
    Array.isArray(b.authors) &&
    Array.isArray(b.editions) &&
    typeof b.defaultEdition === 'object' &&
    b.defaultEdition !== null
  );
}
