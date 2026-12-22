import { DatabaseSync } from 'node:sqlite';
import type { CatalogBook } from '@audiostream/shared';
import { languageKey } from './ebook-language.js';
import { normalizeKey } from './grouping.js';

export interface EbookManifest {
  path?: string;
  trackPaths?: (string | undefined)[];
  trackTitle?: string | null;
  publisher?: string | null;
  session?: { chapters?: { title?: string | null }[] };
}

function basename(path?: string) {
  return path && path.length <= 4096 ? path.split(/[\\/]/).at(-1)?.trim() ?? '' : '';
}

export function isAudioAdaptation(book: CatalogBook, manifest?: EbookManifest): boolean {
  const edition = book.defaultEdition;
  if (edition?.isGraphicAudio) return true;
  const publishers = [book.publisher, edition?.publisher, manifest?.publisher];
  const tracks = (manifest?.trackPaths ?? []).slice(0, 100).map(basename);
  const chapters = (manifest?.session?.chapters ?? []).slice(0, 100).map(c => c.title);
  const fields = [book.title, book.subtitle, edition?.title, ...(edition?.narrators ?? []), ...publishers,
    basename(manifest?.path), manifest?.trackTitle, ...tracks, ...chapters];
  const drama = /\b(?:graphic\s*audio|full[- ]cast|dramati[sz](?:ed|ation)|(?:radio|audio)[- ](?:drama|play)s?|BBC (?:radio )?collection)\b/i;
  if (fields.some(value => value && drama.test(value))) return true;
  // BBC also publishes ordinary readings. Require independent evidence of
  // an episodic production before treating its publisher as a signal.
  const episodes = new Set<number>();
  for (const field of [...tracks, ...chapters]) {
    const number = field && /\bepisode[ ._-]*(\d+)\b/i.exec(field);
    if (number) episodes.add(Number(number[1]));
  }
  return episodes.size >= 2 && publishers.some(value => value && /\b(?:BBC|radio)\b/i.test(value));
}

// A folder can point to one story in an audiobook filed as a collection.
// Both fractional sequence labels must refer to the same series and interval.
// Never infer a single story from a recording with several named tracks.
function recordedStory(original: string, title: string, manifest?: EbookManifest) {
  const fractional = /^(.{3,120}?) (\d{1,3})\.\d+ [-–—] (.{3,160})$/;
  const collection = fractional.exec(original);
  const part = fractional.exec(basename(manifest?.path));
  const tracks = manifest?.trackPaths;
  if (!collection || !part || !tracks?.length || tracks.length > 100 ||
      normalizeKey(collection[1]) !== normalizeKey(part[1]) || collection[2] !== part[2] ||
      normalizeKey(collection[3]) !== normalizeKey(title)) return;
  const key = normalizeKey(part[3]);
  if (key.length < 4 || key === normalizeKey(title)) return;
  let confirmed = false;
  for (const track of tracks) {
    const name = basename(track).replace(/\.(?:mp3|m4a|m4b)$/i, '').replace(/^(?:\d+ - )+/, '');
    if (/^(?:intro|outro|(?:opening|closing) credits)$/i.test(name)) continue;
    if (normalizeKey(name) === key) confirmed = true;
    else if (normalizeKey(name.replace(/ (?:- )?(?:intro|outro)$/i, '')) !== key) return;
  }
  if (confirmed) return part[3].trim();
}

function singleFileTitle(book: CatalogBook, manifest?: EbookManifest) {
  if (book.authors.length !== 1 || manifest?.trackPaths?.length !== 1 || !manifest.path ||
      manifest.path.length > 4096) return;
  const dirs = manifest.path.split(/[\\/]/).filter(Boolean);
  const author = book.authors[0];
  if (normalizeKey(dirs.at(-2) ?? '') !== normalizeKey(author) ||
      normalizeKey(dirs.at(-1) ?? '') !== normalizeKey(book.title)) return;
  const file = basename(manifest.trackPaths[0]);
  if (!/\.(?:m4a|m4b|mp3)$/i.test(file) || file.length > 300) return;
  const stem = file.replace(/\.[^.]+$/, '');
  const tag = normalizeKey(manifest.trackTitle ?? '');
  // E.g. an author + "Stories" placeholder, and a named collection in the
  // single audio file with a subtitle beginning "Stories of ...".
  const collection = /^(.{5,120}?):? (Stories of .+)$/i.exec(stem);
  if (collection && normalizeKey(book.title) === normalizeKey(author + ' stories') &&
      (!tag || tag === normalizeKey(stem))) {
    const surname = normalizeKey(author.split(/\s+/).at(-1)!);
    if (surname.length >= 4 && collection[1].split(/\s+/).some(word => normalizeKey(word) === surname)) {
      return { ...book, title: collection[1], subtitle: collection[2] };
    }
  }
  // Require a single word inserted inside the catalog title and an embedded
  // title or ASIN. Reject competing work titles and sequel numbers.
  const asin = /\s+\[B0[A-Z0-9]{8}\]$/i;
  const work = /^(.{5,140}?) [-–—] (.{5,200})$/.exec(stem.replace(asin, ''));
  if (!work || (tag ? tag !== normalizeKey(work[1]) : !asin.test(stem))) return;
  const words = work[1].split(/\s+/);
  if (words.length < 4 || words.length !== book.title.split(/\s+/).length + 1) return;
  if (words.some((word, i) => i > 0 && i < words.length - 1 && /^\p{L}{3,}$/u.test(word) &&
      normalizeKey(words.filter((_, j) => j !== i).join(' ')) === normalizeKey(book.title))) {
    return { ...book, title: work[1], subtitle: work[2] };
  }
}

// Numbered recordings sometimes use the same short title on every volume.
// The series and the audio tag can supply a distinctive subtitle to search.
function volumeTitle(book: CatalogBook, manifest?: EbookManifest) {
  const folder = /^vol\.? (\d{1,3}) - \d{4} - (.+?)(?: \{[^{}]+\})?$/i.exec(basename(manifest?.path));
  const tag = /^(.{4,120}): (.{10,160}), Volume (\d{1,3})(?: \(Unabridged\))?$/i.exec(manifest?.trackTitle ?? '');
  if (!tag || !folder || tag[3] !== folder[1] || normalizeKey(folder[2]) !== normalizeKey(book.title) ||
      normalizeKey(tag[1]) !== normalizeKey(book.title) || !book.series.some(series =>
        normalizeKey(series.title) === normalizeKey(tag[1] + tag[2]) && Number(series.seq) === Number(tag[3]))) return;
  return { ...book, title: tag[2], subtitle: 'Volume ' + tag[3] };
}

function authorAliases(book: CatalogBook) {
  const match = /^([\p{L}.'’ -]{5,90}?),?\s+(?:Ph\.?D\.?|M\.?D\.?)(?:,\s+(.+))?$/iu.exec(book.authors[0]);
  if (!match || !match[1].includes(' ')) return;
  const full = match[1].trim();
  const short = full.replace(/(\S)\s+\p{L}\.?(?=\s+\p{L})/gu, '$1');
  const authors = [short, full, ...(match[2] ? [match[2]] : []), ...book.authors.slice(1)];
  return { ...book, authors: [...new Set(authors)] };
}

// An exact title alone isn't proof of authorship. Only suggest a different
// name when distinct files agree and no other writer shares that title in
// the requested language. Prefer explicit "Last, First" metadata for order.
function indexedAuthor(book: CatalogBook, original: CatalogBook, folder?: string, path?: string) {
  const key = normalizeKey(book.title);
  // Do not change both title and author from unrelated sources. Distinct
  // stories may share a title even when all indexed files agree.
  if (!path || book.authors.length !== 1 || key.length < 10 || key.length > 200 ||
      !book.title.includes(' ') || !normalizeKey(original.title).includes(key) ||
      !book.series.some(s => s?.seq && /^\d{1,3}$/.test(s.seq)) ||
      folder?.split(/[\\/]/).some(dir => normalizeKey(dir) === normalizeKey(book.authors[0]))) return;
  const language = languageKey(book.defaultEdition?.language) || 'en';
  const files = new Set<string>();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare('SELECT title, author, language, md5 FROM books INDEXED BY by_title WHERE title_key = ? LIMIT 41').all(key);
    if (rows.length > 40) return;
    let name: string | undefined;
    let ordered: string | undefined;
    for (const row of rows) {
      if (languageKey(String(row.language ?? '')) !== language) continue;
      if (normalizeKey(String(row.title ?? '')) !== key || typeof row.author !== 'string' ||
          typeof row.md5 !== 'string' || !/^[a-f\d]{32}$/i.test(row.md5)) return;
      const credit = row.author.replace(/\s+/g, ' ').trim();
      const author = credit.replace(/ \[[^\[\]]{1,90}\]$/, '');
      const comma = /^([\p{L}.'’-]+), ([\p{L}.'’-]+)$/u.exec(author);
      const candidate = comma ? comma[2] + ' ' + comma[1] : author;
      if (!/^\p{L}[\p{L}.'’-]{1,39} \p{L}[\p{L}.'’-]{1,39}$/u.test(candidate) ||
          /\b(?:unknown|various|anonymous|author|editor)\b/i.test(candidate)) return;
      const reverse = candidate.split(' ').reverse().join(', ');
      const variants = [normalizeKey(candidate), normalizeKey(reverse)];
      if (variants.includes(normalizeKey(book.authors[0])) || (name && !variants.includes(normalizeKey(name)))) return;
      const alias = credit.slice(author.length).trim();
      const explicit = Boolean(comma) || alias === '[' + reverse + ']';
      if (alias && !explicit && !normalizeKey(alias).startsWith(normalizeKey(candidate.split(' ')[1]))) return;
      if (ordered && explicit && normalizeKey(ordered) !== normalizeKey(candidate)) return;
      if (explicit) ordered = candidate;
      name ??= candidate;
      files.add(row.md5.toLowerCase());
    }
    if (name && files.size >= 2) return { ...book, authors: [ordered ?? name] };
  } catch {
    // Absent or incompatible optional metadata cannot supply a correction.
  } finally {
    db?.close();
  }
}

export function speechCorrection(query: CatalogBook, original: CatalogBook, manifest?: EbookManifest,
  indexPath?: string): { book: CatalogBook; storyTitle?: string } | undefined {
  const storyTitle = recordedStory(original.title, query.title, manifest);
  if (storyTitle) return { book: query, storyTitle };
  const book = singleFileTitle(query, manifest) ?? volumeTitle(query, manifest) ??
    authorAliases(query) ?? indexedAuthor(query, original, manifest?.path, indexPath?.trim());
  if (book) return { book };
}
