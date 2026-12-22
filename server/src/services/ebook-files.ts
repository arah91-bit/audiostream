import { createHash, hash } from 'node:crypto';
import { posix } from 'node:path';
import { loadBuffer } from 'cheerio';
import { PDFDocument } from 'pdf-lib';
import { fromBufferPromise, type Entry } from 'yauzl';
import { crc32 } from 'node:zlib';
import type { EbookChapter, EbookFormat } from '@audiostream/shared';

export const ebookLimit = 64 * 1024 * 1024;

export async function readResponse(response: Response, limit = ebookLimit): Promise<Buffer> {
  if (!response.ok || !response.body || response.status === 206 ||
      Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Invalid ebook response');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Ebook response is too large');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export interface EbookFile {
  format: EbookFormat;
  revision: string;
  bytes: Buffer;
  chapters: EbookChapter[];
  language?: string;
  publicationTitle?: string;
  creator?: string;
}

async function readEpub(bytes: Buffer): Promise<Pick<EbookFile, 'chapters' | 'language' | 'publicationTitle' | 'creator'>> {
  const archive = await fromBufferPromise(bytes, { lazyEntries: true, autoClose: false });
  const entries = new Map<string, Entry>();
  try {
    if (archive.entryCount > 10_000) throw new Error('Too many EPUB resources');
    for await (const entry of archive.eachEntry()) {
      if (entries.has(entry.fileName)) throw new Error('Duplicate EPUB resource');
      entries.set(entry.fileName, entry);
    }
    let expanded = 0;
    async function read(name: string) {
      const entry = entries.get(name);
      if (!entry || entry.uncompressedSize > 8 * 1024 * 1024) throw new Error('Invalid EPUB resource');
      expanded += entry.uncompressedSize;
      if (expanded > 32 * 1024 * 1024) throw new Error('EPUB text is too large');
      const stream = await archive.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      const result = Buffer.concat(chunks);
      if (crc32(result) !== entry.crc32) throw new Error('Corrupt EPUB resource');
      return result;
    }

    if ((await read('mimetype')).toString().trim() !== 'application/epub+zip') throw new Error('Invalid EPUB');
    const container = loadBuffer(await read('META-INF/container.xml'), { xml: true });
    const opf = container('rootfile').first().attr('full-path');
    if (!opf) throw new Error('Missing EPUB package');
    const pkg = loadBuffer(await read(opf), { xml: true });
    const language = pkg('metadata > dc\\:language, metadata > language').first().text().trim();
    const manifest = new Map(pkg('manifest > item').toArray().map((item) => [
      pkg(item).attr('id'), pkg(item).attr('href'),
    ]));
    const spine = pkg('spine > itemref').toArray();
    if (spine.length > 2000) throw new Error('Too many EPUB chapters');
    const chapters: EbookChapter[] = [];
    for (const ref of spine) {
      const href = manifest.get(pkg(ref).attr('idref'));
      if (!href) throw new Error('Missing EPUB spine entry');
      const name = posix.normalize(posix.join(posix.dirname(opf), decodeURIComponent(href.split(/[?#]/)[0])));
      const chapter = loadBuffer(await read(name));
      chapter('script, style, iframe, svg, noscript').remove();
      const title = chapter('h1,h2,h3').first().text().trim() ||
        chapter('title').first().text().trim() || `Section ${chapters.length + 1}`;
      chapter('br').replaceWith('\n');
      chapter('p,li,blockquote,div,section,h1,h2,h3,h4,pre').before('\n').after('\n');
      const paragraphs = chapter('body').text().split(/\n+/)
        .map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (paragraphs.length) chapters.push({ title, paragraphs });
    }
    if (!chapters.length) throw new Error('EPUB has no readable text');
    const publicationTitle = pkg('metadata > dc\\:title, metadata > title').first().text().trim();
    const creator = pkg('metadata > dc\\:creator, metadata > creator').first().text().trim();
    return { chapters, ...(language && { language }), ...(publicationTitle && { publicationTitle }),
      ...(creator && { creator }) };
  } finally {
    archive.close();
  }
}

export async function validateEbook(bytes: Buffer): Promise<EbookFile> {
  const revision = hash('sha256', bytes);
  if (bytes.subarray(0, 5).toString() === '%PDF-') {
    if (!/%%EOF\s*$/.test(bytes.subarray(-2048).toString())) throw new Error('Incomplete PDF');
    const pdf = await PDFDocument.load(bytes, { throwOnInvalidObject: true, updateMetadata: false });
    if (!pdf.getPageCount()) throw new Error('PDF has no pages');
    return { format: 'pdf', revision, bytes, chapters: [] };
  }
  if (bytes.subarray(0, 2).toString() !== 'PK') throw new Error('Unsupported ebook format');
  return { format: 'epub', revision, bytes, ...await readEpub(bytes) };
}

export function matchesAnnaHash(bytes: Buffer, md5: string): boolean {
  // Anna's Archive uses the file MD5 as its identifier, independent of our SHA-256 revision.
  return createHash('md5').update(bytes).digest('hex') === md5.toLowerCase();
}
