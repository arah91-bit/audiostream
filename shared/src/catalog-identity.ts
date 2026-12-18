const PART_RE = /\s*[\(\[]?\s*(?:part\s*)?(\d+)\s*of\s*(\d+)\s*[\)\]]?/i;
const FORMAT_RE =
  /\s*[\(\[]\s*(?:dramatiz\w*(?:\s+adaptation)?|GA|unabridged|abridged)\s*[\)\]]/gi;
const SERIES_COLON_RE = /:\s*[^:]+,\s*Book\s*\d+$/i;

export function stripReleaseNoise(text: string): string {
  if (!text) return '';
  return text.replace(FORMAT_RE, '').replace(PART_RE, '').replace(SERIES_COLON_RE, '')
    .replace(/^[\s\-:,;]+|[\s\-:,;]+$/g, '');
}

export function normalizeKey(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
}

export function catalogBookKey(title: string, primaryAuthor: string, fallbackId?: string): string {
  const titleKey = normalizeKey(stripReleaseNoise(title));
  return !titleKey && fallbackId ? fallbackId : `${normalizeKey(primaryAuthor)}::${titleKey}`;
}
