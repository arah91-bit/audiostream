import type { EbookChapter } from './index.js';

export function passageSections(chapters: EbookChapter[]) {
  let offset = 0;
  return chapters.map((chapter) => {
    const start = offset;
    const paragraphs = chapter.paragraphs.map((text) => {
      const words = text.trim().split(/\s+/u).filter(Boolean);
      const paragraph = { start: offset, words };
      offset += words.length;
      return paragraph;
    });
    return { title: chapter.epub?.label ?? chapter.title, start, paragraphs, epub: chapter.epub };
  });
}
