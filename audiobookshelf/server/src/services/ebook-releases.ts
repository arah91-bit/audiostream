import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { checkDownloadMount } from './download-mount.js';
import { ebookLimit, readResponse, validateEbook } from './ebook-files.js';
import { normalizeKey } from './grouping.js';
import { isLanguageLabel, languageKey } from './ebook-language.js';
import { seriesKeys, volumeParser } from './ebook-volumes.js';

// Only expand a conjunction between words for candidates that must also
// match the recording. Leave names like AT&T and numeric ranges unchanged.
function spokenConjunction(text: string) {
  return text.replace(/(\p{L})[.\s]+&[.\s]+(?=\p{L})/gu, '$1 and ');
}

function authorKeys(name: string) {
  if (name.length > 1024) return [];
  const parts = name.split(',').map(s => s.trim());
  const keys = [normalizeKey(name)];
  if (parts.length === 2) keys.push(normalizeKey(parts.reverse().join(' ')));
  else if (parts.length === 1 && name.trim().includes(' ')) {
    const words = name.trim().split(/\s+/);
    keys.push(normalizeKey(words.pop()! + words.join('')));
  }
  return keys.filter(Boolean);
}

export function ebookMatch(book: CatalogBook, edition: Edition) {
  const volume = volumeParser(book);
  const title = normalizeKey(volume(book.title).label);
  const names = new Set(book.authors.slice(0, 20).flatMap(authorKeys));
  const titles = new Set([title, normalizeKey(volume(book.title + ' ' + (book.subtitle ?? '')).label), title + 'anovel']);
  if (/\sversus\s/i.test(book.title)) titles.add(normalizeKey(book.title.replace(/\sversus\s/i,' vs ')));
  if (/\svs\.?\s/i.test(book.title)) titles.add(normalizeKey(book.title.replace(/\svs\.?\s/i,' versus ')));
  titles.delete('');
  const series = seriesKeys(book);
  // Preserve language names and abbreviations that are themselves part of a
  // title or author, for example The English Patient and Dan Brown.
  const words = new Set([book.title, book.subtitle, ...book.authors.slice(0, 20), ...(book.series ?? []).slice(0, 20).map(s => s?.title)]
    .flatMap(value => typeof value === 'string' ? value.slice(0, 1024).toLowerCase().match(/[a-z]+/g) ?? [] : []));
  const wanted = languageKey(edition.language) || 'en';
  const labels = new Set<string>();
  for (const t of titles) for (const a of names) {
    labels.add(t + a);
    labels.add(t + 'by' + a);
    labels.add(a + t);
    for (const s of series) {
      labels.add(a + s + t);
      labels.add(t + s + a);
      labels.add(t + s + 'by' + a);
    }
  }

  function matches(key: string, allowed: Set<string>) {
    if (allowed.has(key)) return true;
    return series.some(s => (key.startsWith(s) && allowed.has(key.slice(s.length))) ||
      (key.endsWith(s) && allowed.has(key.slice(0, -s.length))));
  }

  function matchesTitle(value: string) {
    if (!value || value.length > 1024) return false;
    const parsed = volume(value);
    return parsed.status !== 'conflict' && matches(normalizeKey(parsed.label), titles);
  }
  const matchesAuthor = (value: string) => authorKeys(value).some(name => names.has(name));

  return {
    matchesTitle, matchesAuthor,
    // A fallback for mislabeled series, subtitles or contributors. A positive
    // result is only permission to test the EPUB against the actual recording.
    forSpeechCheck(label: string, repeatedTitle = false) {
      if (names.has(title) && !repeatedTitle) return;
      if (!title || label.length > 512 || !/\bepub\b/i.test(label) || volume(label).status === 'conflict' ||
          /\b(?:box\s*set|packs?|summary|summaries|abridged|omnibus|workbook|audiobook|mp3|m4b)\b/i.test(label)) return;
      const parts = spokenConjunction(label).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      if (parts.some(w => !words.has(w) && isLanguageLabel(w) && languageKey(w) !== wanted)) return;
      const keys = parts.map(normalizeKey);
      const subtitleAt = book.title.indexOf(': ');
      const short = subtitleAt > 0 ? normalizeKey(spokenConjunction(book.title.slice(0, subtitleAt))) : '';
      const titleKeys = new Set([title, normalizeKey(spokenConjunction(volume(book.title).label))]);
      const complete = /\b(?:complete|collected)\b/i.test(book.title) && /\b(?:complete|collected)\b/i.test(label);
      if (short.length >= 5 && !names.has(short) && (complete || !series.includes(short))) titleKeys.add(short);
      const contains = (options: Set<string>) => keys.some((_, i) => {
        let current = '';
        for (let j = i; j < keys.length; j++) {
          current += keys[j];
          if (options.has(current)) {
            if (options === titleKeys && /^\d{1,3}$/.test(keys[j + 1] ?? '')) return false;
            return true;
          }
        }
        return false;
      });
      if (contains(titleKeys) && contains(names)) return { format: 'epub', labeled: false };
    },
    release(label: string) {
      if (!title || label.length > 512) return;
      const parsed = volume(label);
      if (parsed.status === 'conflict') return;
      if (/\b(?:epub|pdf|ebook)-(?:(?:box)?set|packs?|summary|abridged|collection|omnibus|audiobook|mp3|m4b)\b/i.test(label)) return;
      const format = /\bepub\b/i.test(parsed.label) ? 'epub' : /\bpdf\b/i.test(parsed.label) ? 'pdf' : undefined;
      if (!format) return;
      const langs: string[] = [];
      const clean = parsed.label.replace(/\s*\[VIP\]\s*$/i, '').replace(/\b(?:[a-z]{2}-[a-z]{2}|[a-z]{2,})\b/gi, token => {
        const word = token.toLowerCase().split('-')[0];
        if (words.has(word) || !isLanguageLabel(word)) return token;
        langs.push(languageKey(word));
        return ' ';
      }).replace(/\b(epub|ebooks?|pdf)-[a-z0-9]{2,16}(?:-xpost)?$/i, '$1')
        .replace(/\b(?:epub|pdf|azw3|mobi|ebooks?|retail|digital)\b/gi, ' ');
      if (langs.some(lang => lang !== wanted)) return;
      if (!matches(normalizeKey(clean), labels) &&
          !matches(normalizeKey(clean.replace(/\b(?:19|20)\d{2}\s*[^\p{L}\p{N}]*$/u, '')), labels)) return;
      if (format === 'pdf' && !langs.length && wanted !== 'en') return;
      return { format, labeled: Boolean(langs.length), ...(parsed.status === 'match' && { volumeMatch: true }) };
    },
    async validate(bytes: Buffer, expected: { format: string; labeled: boolean }) {
      const file = await validateEbook(bytes);
      const lang = languageKey(file.language);
      if (file.format !== expected.format || (lang ? lang !== wanted : !expected.labeled && wanted !== 'en') ||
          (file.publicationTitle && !matchesTitle(file.publicationTitle)) ||
          (file.creator && !matchesAuthor(file.creator))) {
        throw new Error('Downloaded ebook does not match the requested edition');
      }
      return file;
    },
  };
}

export async function completedEbook(mapping: { remoteDirectory: string; completedDirectory: string },
  storage: string, format: string, signal: AbortSignal) {
  const relative = path.posix.relative(mapping.remoteDirectory, storage);
  if (!path.isAbsolute(storage) || !relative || relative.startsWith('..') || storage.split('/').includes('..')) {
    throw new Error('Ebook outside completed mount');
  }
  await checkDownloadMount(mapping.completedDirectory);
  const root = await realpath(mapping.completedDirectory);
  const matches: string[] = [];
  let count = 0;
  async function visit(file: string, depth: number) {
    signal.throwIfAborted();
    if (++count > 512 || depth > 5 || await realpath(file) !== file) throw new Error('Unsafe ebook directory');
    const entry = await lstat(file);
    if (entry.isDirectory()) {
      for (const name of await readdir(file)) await visit(path.join(file, name), depth + 1);
    } else if (!entry.isFile()) throw new Error('Unexpected ebook entry');
    else if (path.extname(file).toLowerCase() === '.' + format) matches.push(file);
  }
  await visit(path.join(root, relative), 0);
  if (matches.length !== 1) throw new Error('Expected exactly one matching ebook');
  const handle = await open(matches[0], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > ebookLimit || await realpath('/proc/self/fd/' + handle.fd) !== matches[0]) {
      throw new Error('Unsafe completed ebook');
    }
    const stream = handle.createReadStream({ signal, autoClose: false });
    return await readResponse(new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>));
  } finally {
    await handle.close();
  }
}
