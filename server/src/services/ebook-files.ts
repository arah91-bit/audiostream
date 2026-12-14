import { createHash, hash } from 'node:crypto';
import { posix } from 'node:path';
import { loadBuffer } from 'cheerio';
import { PDFDocument } from 'pdf-lib';
import { fromBufferPromise, type Entry } from 'yauzl';
import { crc32 } from 'node:zlib';
import type { EbookChapter, EbookEpubSection, EbookFormat } from '@audiostream/shared';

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

function archiveTarget(base: string, href: string) {
  const supplied = href.trim();
  if (!supplied || /^(?:[\w+.-]+:|[\/\\])/.test(supplied)) return null;
  const hash = supplied.indexOf('#');
  try {
    const rawPath = decodeURIComponent(hash < 0 ? supplied : supplied.slice(0, hash));
    const path = rawPath ? posix.normalize(posix.join(posix.dirname(base), rawPath)) : base;
    const fragment = hash < 0 ? '' : decodeURIComponent(supplied.slice(hash + 1));
    return path.startsWith('../') || path.startsWith('/') || path.includes('\\') ? null : { path, fragment };
  } catch { return null; }
}

const imageTypes: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};

export async function readEpubImage(bytes: Buffer, path: string) {
  const type = imageTypes[posix.extname(path).toLowerCase()];
  if (!type) return null;
  const archive = await fromBufferPromise(bytes, { lazyEntries: true, autoClose: false });
  try {
    if (archive.entryCount > 10_000) return null;
    for await (const entry of archive.eachEntry()) {
      if (entry.fileName !== path || entry.uncompressedSize > 5 * 1024 * 1024) continue;
      const stream = await archive.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      if (crc32(data) !== entry.crc32) return null;
      const valid = type === 'image/jpeg' ? data[0] === 0xff && data[1] === 0xd8 :
        type === 'image/png' ? data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) :
        type === 'image/webp' ? data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' :
        /^GIF8[79]a/.test(data.toString('ascii', 0, 6));
      return valid ? { data, type } : null;
    }
    return null;
  } finally {
    archive.close();
  }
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
    const labels = new Map<string, string>();
    const addLabel = (navigationFile: string, href: string | undefined, label: string) => {
      const target = href ? archiveTarget(navigationFile, href) : null;
      if (target && label.trim() && !labels.has(target.path)) labels.set(target.path, label.trim().slice(0, 200));
    };
    const nav = pkg('manifest > item').toArray().find((item) => pkg(item).attr('properties')?.split(/\s+/).includes('nav'));
    const navPath = nav && archiveTarget(opf, pkg(nav).attr('href') ?? '')?.path;
    const ncxHref = manifest.get(pkg('spine').attr('toc'));
    const ncxPath = ncxHref ? archiveTarget(opf, ncxHref)?.path : null;
    if (navPath) {
      try {
        const html = loadBuffer(await read(navPath));
        html('nav').filter((_i, element) => html(element).attr('epub:type')?.split(/\s+/).includes('toc') ?? false)
          .find('a[href]').each((_i, element) => { addLabel(navPath, html(element).attr('href'), html(element).text()); });
      } catch { /* Use spine headings if the publication's navigation document is unavailable. */ }
    }
    if (ncxPath && !labels.size) {
      try {
        const xml = loadBuffer(await read(ncxPath), { xml: true });
        xml('navPoint').each((_i, element) => {
          addLabel(ncxPath, xml(element).children('content').attr('src'), xml(element).children('navLabel').text());
        });
      } catch { /* Use spine headings if the publication's navigation document is unavailable. */ }
    }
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
      const epub: EbookEpubSection = { path: name, label: labels.get(name) ?? title, anchors: [], links: [], images: [] };
      type Marker = { fragment: string } | { target: { path: string; fragment: string }; label: string } | { image: string; alt: string };
      const markers: Marker[] = [];
      const marker = (data: Marker) => `\uE000${markers.push(data) - 1}\uE001`;
      chapter('body [id], body a[href], body img[src]').each((_index, element) => {
        if (markers.length > 4000) return;
        const entry = chapter(element);
        const fragment = entry.attr('id')?.trim();
        if (fragment) entry.before(marker({ fragment }));
        const href = entry.attr('href');
        const target = href ? archiveTarget(name, href) : null;
        if (target && entries.has(target.path)) entry.before(marker({ target, label: entry.text().trim().slice(0, 120) }));
        const src = entry.attr('src');
        const image = src ? archiveTarget(name, src) : null;
        if (image && entries.has(image.path) && Object.hasOwn(imageTypes, posix.extname(image.path).toLowerCase())) {
          entry.before(marker({ image: image.path, alt: entry.attr('alt')?.trim().slice(0, 250) ?? '' }));
        }
      });
      const paragraphs: string[] = [];
      const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
      for (const row of chapter('body').text().split(/\n+/)) {
        const pattern = /\uE000(\d+)\uE001/g;
        let clean = '', end = 0;
        for (const match of row.matchAll(pattern)) {
          clean += row.slice(end, match.index);
          end = match.index + match[0].length;
          const data = markers[Number(match[1])];
          if (!data) continue;
          const prefix = normalize(clean);
          const position = { paragraph: paragraphs.length, word: prefix ? prefix.split(' ').length - Number(!/\s$/.test(clean)) : 0 };
          if ('fragment' in data) epub.anchors.push({ fragment: data.fragment, position });
          else if ('target' in data) epub.links.push({ position, ...data.target, label: data.label });
          else epub.images.push({ paragraph: paragraphs.length, path: data.image, alt: data.alt });
        }
        clean = normalize(clean + row.slice(end));
        if (clean) paragraphs.push(clean);
      }
      if (paragraphs.length) chapters.push({ title, paragraphs, epub });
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
