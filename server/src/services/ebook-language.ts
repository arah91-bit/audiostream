// Catalogs use a mix of English names, ISO 639 codes and locale tags.
const languages = new Map([
  ['en', 'english', 'eng'], ['es', 'spanish', 'spa'], ['fr', 'french', 'fra', 'fre'],
  ['de', 'german', 'deu', 'ger'], ['it', 'italian', 'ita'], ['pt', 'portuguese', 'por'],
  ['nl', 'dutch', 'nld', 'dut'], ['sv', 'swedish', 'swe'], ['da', 'danish', 'dan'],
  ['no', 'norwegian', 'nor'], ['fi', 'finnish', 'fin'], ['ru', 'russian', 'rus'],
  ['pl', 'polish', 'pol'], ['ja', 'japanese', 'jpn'], ['ko', 'korean', 'kor'],
  ['zh', 'chinese', 'mandarin', 'zho', 'chi'], ['ar', 'arabic', 'ara'], ['hi', 'hindi', 'hin'],
  ['uk', 'ukrainian', 'ukr'], ['tr', 'turkish', 'tur'], ['cs', 'czech', 'ces', 'cze'],
  ['', 'unknown', 'und', 'unspecified', 'n/a', 'none'],
].flatMap(([code, ...names]) => [code, ...names].map(name => [name, code] as const)));

export function languageKey(value?: string | null): string {
  const tag = value?.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  return languages.get(tag) ?? tag;
}

export function isLanguageLabel(value: string): boolean {
  return Boolean(languages.get(value.toLowerCase()));
}

// This check can only nominate a candidate for speech verification. Sample
// three disjoint windows, so an English title page or introduction on a
// translation cannot override the language recorded by its publisher.
const englishWords = new Set(('the and of to was that with this his her she he they them their had have ' +
  'were there would could should what when where who which how about from into for out but not you your ' +
  'said been him our we did some then more than are those these just through').split(' '));

export function hasEnglishProse(chapters: { paragraphs: string[] }[]) {
  const paragraphs = chapters.flatMap(chapter => chapter.paragraphs);
  const length = paragraphs.reduce((total, text) => total + text.length + 1, 0);
  const width = Math.min(4096, Math.floor(length / 4));
  if (width < 240) return false;
  return [0.2, 0.5, 0.8].every(center => {
    let skip = Math.floor(length * center - width / 2);
    let sample = '';
    for (const text of paragraphs) {
      if (skip <= text.length) {
        sample += text.slice(skip, skip + width - sample.length) + ' ';
        if (sample.length >= width) break;
      }
      skip = Math.max(0, skip - text.length - 1);
    }
    const words = sample.toLowerCase().match(/\p{L}+/gu) ?? [];
    const hits = words.filter(word => englishWords.has(word));
    return words.length >= 40 && hits.length >= 0.12 * words.length && new Set(hits).size >= 5;
  });
}
