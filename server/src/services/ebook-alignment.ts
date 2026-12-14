import { hash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { passageSections } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import { validateEbook, type EbookFile } from './ebook-files.js';
import { normalizeKey } from './grouping.js';
import { refinePassage } from './passage-inference.js';
import type { PassageAnchor } from './passage-map.js';
export { verifyFlexibleAlignment } from './flexible-alignment.js';

// A single transcript may match a repeated phrase. Require independent hits
// across both assets with approximately the same narration rate between them.
function consistentAnchors(hits: PassageAnchor[], duration: number, lastWord: number) {
  const chains: PassageAnchor[][] = [];
  for (const hit of hits) {
    let best: PassageAnchor[] = [];
    for (const chain of chains) {
      const previous = chain.at(-1)!;
      const audio = (hit.time - previous.time) / duration;
      const text = (hit.word - previous.word) / lastWord;
      if (audio < 0.09 || text < 0.07 || text < 0.55 * audio || text > 1.55 * audio) continue;
      if (chain.length > best.length) best = chain;
    }
    chains.push([...best, hit]);
  }
  return chains.filter(chain => {
    const first = chain[0], last = chain.at(-1)!;
    return chain.length >= 3 && last.time - first.time >= 0.5 * duration &&
      last.word - first.word >= 0.45 * lastWord;
  }).sort((a, b) => b.length - a.length)[0] ?? [];
}

// Returns only transcript-confirmed interior anchors. Never probe by saving a
// checkpoint or opening a playback session, which would move listener progress.
export async function verifyAlignment(
  abs: AbsClient,
  settings: Readonly<Record<string, string>>,
  manifest: Awaited<ReturnType<AbsClient['getAudioManifest']>>,
  file: Pick<EbookFile, 'format' | 'chapters'>,
  signal?: AbortSignal,
): Promise<PassageAnchor[]> {
  const { session } = manifest;
  const { duration } = session;
  if (file.format !== 'epub' || !Number.isFinite(duration) || duration < 90) return [];
  if (!settings.absApiKey || !settings.speechUrl) throw new Error('Audio and speech connections are required for alignment.');
  // Extremely large collections must go through section selection first.
  // Stop counting early, before tokenizing every paragraph for each clip.
  let count = 0;
  for (const chapter of file.chapters) {
    for (const paragraph of chapter.paragraphs) {
      count += paragraph.match(/\S+/gu)?.length ?? 0;
      if (count > 12 * duration) return [];
    }
  }
  const words = passageSections(file.chapters).flatMap(s => s.paragraphs.flatMap(p => p.words));
  const lastWord = words.length - 1;
  if (lastWord < 100) return [];

  const hits: PassageAnchor[] = [];
  const samples: PassageAnchor[] = [];
  let failures = 0;
  // Sample one clip per window. Shift within the window on silence, a track
  // boundary, an implausible match or a transient speech service failure.
  for (const center of [0.12, 0.31, 0.5, 0.69, 0.88]) {
    for (const fraction of [center, center + (center < 0.5 ? 0.045 : -0.045)]) {
      signal?.throwIfAborted();
      const time = Math.min(duration - 15, duration * fraction);
      let hit;
      try {
        hit = await refinePassage(abs, settings.absApiKey, session, time, words, settings, signal);
      } catch {
        signal?.throwIfAborted();
        failures++;
        continue;
      }
      if (!hit || !Number.isFinite(hit.time) || hit.time <= 0 || hit.time >= duration ||
          Math.abs(hit.time - time) > 2 || !Number.isSafeInteger(hit.word) || hit.word <= 0 || hit.word >= lastWord) continue;
      if (fraction === center) samples.push({time:hit.time, word:hit.word});
      if (Math.abs(hit.time / duration - hit.word / lastWord) > 0.15) continue;
      hits.push({ time: hit.time, word: hit.word });
      break;
    }
  }
  const anchors = consistentAnchors(hits, duration, lastWord);
  // A separate abridgment or the first part of a recording can have
  // near-constant pace while covering only part of the published text.
  // Require all five independent clips and a plausible, steady word rate.
  if (!anchors.length && samples.length === 5) {
    const first = samples[0], last = samples[4];
    const rate = (last.word - first.word) / (last.time - first.time);
    if (rate >= 1 && rate <= 4 && rate * duration < .8 * lastWord &&
        samples.slice(1).every((hit, i) => {
          const local = (hit.word - samples[i].word) / (hit.time - samples[i].time);
          return local >= .65 * rate && local <= 1.35 * rate;
        })) return samples;
  }
  if (!anchors.length && failures >= 5) throw new Error('Repeated audio or speech service failures during alignment.');
  return anchors;
}

// A deterministic ZIP with five fixed ASCII paths. All members are stored
// uncompressed, with EPUB's mimetype first and no extra fields.
function storyArchive(resources: [string, string][]) {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of resources) {
    const name = Buffer.from(path);
    const body = Buffer.from(text);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4); // ZIP 2.0
    header.writeUInt16LE(0x21, 12); // 1980-01-01, the ZIP epoch
    header.writeUInt32LE(crc32(body), 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4); // version needed through extra length
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    files.push(header, name, body);
    offset += header.length + name.length + body.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(resources.length, 8);
  end.writeUInt16LE(resources.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}

function xmlText(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export async function packageStory(source: EbookFile, heading: string, paragraphs: string[]) {
  const invalid = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
  if (!paragraphs.length || heading.length > 200 || invalid.test(heading)) return;
  const title = xmlText(heading);
  const language = source.language && /^[a-z]{2,3}(?:-[a-z0-9]{1,8}){0,4}$/i.test(source.language) ? source.language : 'und';
  const html = `<?xml version="1.0" encoding="UTF-8"?>
    <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
    <head><meta charset="utf-8"/><title>${title}</title></head><body>`;
  const end = '</body></html>';
  const rows: string[] = [];
  let size = Buffer.byteLength(html + end);
  for (const paragraph of paragraphs) {
    if (invalid.test(paragraph)) return;
    const row = `<p>${xmlText(paragraph)}</p>`;
    size += Buffer.byteLength(row);
    if (size > 8 * 1024 * 1024) return;
    rows.push(row);
  }
  const story = html + rows.join('') + end;
  const bytes = storyArchive([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`],
    ['content.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:identifier id="uid">urn:sha256:${hash('sha256', story)}</dc:identifier>
        <dc:title>${title}</dc:title><dc:language>${language}</dc:language>
        <meta property="dcterms:modified">1980-01-01T00:00:00Z</meta>
      </metadata><manifest>
        <item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>
        <item id="story" href="story.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine><itemref idref="story"/></spine></package>`],
    ['nav.xhtml', html + `<nav epub:type="toc"><ol><li><a href="story.xhtml">${title}</a></li></ol></nav>` + end],
    ['story.xhtml', story],
  ]);
  const result = await validateEbook(bytes);
  const [chapter] = result.chapters;
  if (result.format !== 'epub' || result.chapters.length !== 1 || result.revision === source.revision ||
      result.publicationTitle !== heading || chapter.paragraphs.length !== paragraphs.length ||
      chapter.paragraphs.some((text, i) => text !== paragraphs[i])) return;
  return result;
}

// Use only contiguous, explicitly named sections from the validated EPUB.
// Never infer the next story boundary from paragraphs or from a partial title.
export async function verifyStory(
  abs: AbsClient,
  settings: Readonly<Record<string, string>>,
  manifest: Awaited<ReturnType<AbsClient['getAudioManifest']>>,
  file: EbookFile,
  storyTitle: string,
  signal?: AbortSignal,
): Promise<{ file: EbookFile; anchors: PassageAnchor[] } | undefined> {
  signal?.throwIfAborted();
  if (file.format !== 'epub' || !storyTitle || storyTitle.length > 200) return;
  const key = normalizeKey(storyTitle);
  if (!key) return;
  let heading = '', last = -1;
  const paragraphs: string[] = [];
  for (const [index, chapter] of file.chapters.entries()) {
    const match = [chapter.epub?.label, chapter.title].find(label => label && normalizeKey(label) === key);
    if (!match) continue;
    if (last !== -1 && index !== last + 1) return;
    last = index;
    heading ||= match.trim();
    for (const paragraph of chapter.paragraphs) paragraphs.push(paragraph);
  }
  if (!heading) return;
  const story = await packageStory(file, heading, paragraphs);
  if (!story) return;
  const anchors = await verifyAlignment(abs, settings, manifest, story, signal);
  if (anchors.length >= 3) return { file: story, anchors };
}
