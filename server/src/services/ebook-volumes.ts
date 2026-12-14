import type { CatalogBook } from '@audiostream/shared';
import { normalizeKey } from './grouping.js';

function sequence(value: string): number {
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  const roman: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  const digits = [...value.toLowerCase()].map(c => roman[c]);
  return digits.reduce((n, digit, i) => n + (digit < digits[i + 1] ? -digit : digit), 0);
}

// A bare number is a sequence only after the name of a known series. Keep
// other numbers in the title so e.g. "1984" and "Dune 2" cannot disappear.
function parse(text: string, series: string[]) {
  const values: number[] = [];
  let range = false;
  const label = text.replaceAll('_', ' ').replace(
    /(?:(\b(?:vol(?:ume)?s?|parts?|books?|bk)(?:[.\s-]*#)?|#)[.\s-]*|\b)(\d+(?:\.\d+)?|[ivxlcdm]+)\b/gi,
    (token, marker: string | undefined, number: string, offset: number, input: string) => {
      if (!marker) {
        if (!series.length) return token;
        const prefix = normalizeKey(input.slice(Math.max(0, offset - 512), offset));
        if (!series.some(name => prefix.endsWith(name))) return token;
      }
      if (/^\s*(?:[-–—+&/]|to)\s*#?(?:\d{1,3}|[ivxlcdm]+)\b/i.test(input.slice(offset + token.length))) {
        range = true;
      }
      values.push(sequence(number));
      return ' ';
    });
  return { label, values, range };
}

export function seriesKeys(book: CatalogBook) {
  return (book.series ?? []).slice(0, 20)
    .flatMap(s => typeof s?.title === 'string' && s.title.length <= 512 ? [normalizeKey(s.title)] : [])
    .filter(Boolean);
}

export function volumeParser(book: CatalogBook) {
  const series = seriesKeys(book);
  const target = parse((book.title + ' ' + (book.subtitle ?? '')).slice(0, 2048), series).values;
  if (!target.length) {
    const seq = (book.series ?? []).slice(0, 20).find(s => s?.seq && String(s.seq).length <= 32 && /^(?:\d+(?:\.\d+)?|[ivxlcdm]+)$/i.test(s.seq))?.seq;
    if (seq) target.push(sequence(String(seq)));
  }
  return (text: string) => {
    if (text.length > 2048) return { label: '', status: 'conflict' } as const;
    const { label, values, range } = parse(text, series);
    const status = !values.length ? 'missing' : !range && values.every(n => target.includes(n)) ? 'match' : 'conflict';
    return { label, status } as const;
  };
}

export function ebookVolumes(book: CatalogBook) {
  const parseVolume = volumeParser(book);
  return (text: string) => parseVolume(text).status;
}
