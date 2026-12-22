import { Fragment, memo, useLayoutEffect, useRef, type RefObject } from 'react';
import type { PassageCue, passageSections } from '@audiostream/shared';
import type { ReaderPreferences } from './readerPreferences';

type Section = ReturnType<typeof passageSections>[number];
type Link = NonNullable<Section['epub']>['links'][number];
type TextProps = {
  sections: Section[];
  firstSection: number;
  bookId: string;
  cue?: PassageCue;
  onLinkedPassage: (path: string, fragment: string) => void;
};

// Keep native, selectable runs of text. Only internal links and unusually long
// paragraphs need multiple runs. A word per DOM node makes long books expensive.
export const ReaderText = memo(function ReaderText({ sections, firstSection, bookId, onLinkedPassage, cue }: TextProps) {
  return (
    <article className="reader-text">
      {sections.map((section, index) => {
        const links = new Map<number, Link[]>();
        for (const link of section.epub?.links ?? []) {
          const at = link.position.paragraph;
          if (!links.has(at)) links.set(at, []);
          links.get(at)!.push(link);
        }
        const images = new Map<number, React.ReactNode[]>();
        section.epub?.images.forEach(({ paragraph, alt }, image) => {
          const at = Math.min(paragraph, section.paragraphs.length);
          if (!images.has(at)) images.set(at, []);
          images.get(at)!.push(
            <figure className="reader-figure" key={image}>
              <img src={`/api/ebooks/image?id=${encodeURIComponent(bookId)}&chapter=${firstSection + index}&index=${image}`}
                alt={alt} loading="lazy" decoding="async" />
            </figure>
          );
        });
        const hasTitle = section.paragraphs[0]?.words.join(' ').toLowerCase() === section.title.trim().toLowerCase();
        return (
          <section key={index} aria-label={section.title}>
            {!hasTitle && <h2 dir="auto">{section.title}</h2>}
            {section.paragraphs.map(({ start, words }, paragraph) => {
              const Block = paragraph === 0 && hasTitle ? 'h2' : 'p';
              const content: React.ReactNode[] = [];
              let from = 0;
              function appendText(to: number) {
                while (from < to) {
                  let end = Math.min(to, from + 100);
                  const active = cue && start + from >= cue.word && start + from < cue.endWord;
                  if (cue && start + from < cue.word) end = Math.min(end, cue.word - start);
                  else if (active) end = Math.min(end, cue.endWord - start);
                  const Run = active ? 'mark' : 'span';
                  content.push(<Run key={from} data-start={start + from}>{words.slice(from, end).join(' ') + (end < words.length ? ' ' : '')}</Run>);
                  from = end;
                }
              }
              for (const link of links.get(paragraph) ?? []) {
                appendText(Math.min(words.length, link.position.word + 1));
                content.push(
                  <button type="button" key={`link-${content.length}`} className="reader-link"
                    aria-label={link.label ? `Follow link ${link.label}` : 'Follow link in book'}
                    onClick={() => onLinkedPassage(link.path, link.fragment)}>↗</button>
                );
              }
              appendText(words.length);
              return (
                <Fragment key={paragraph}>
                  {images.get(paragraph)}
                  <Block dir="auto">{content}</Block>
                </Fragment>
              );
            })}
            {images.get(section.paragraphs.length)}
          </section>
        );
      })}
    </article>
  );
});

function lowerBound(length: number, before: (index: number) => boolean) {
  let low = 0, high = length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (before(mid)) low = mid + 1;
    else high = mid;
  }
  return low;
}

// Word offsets are the same whitespace-delimited locations used by passage sync.
function wordRects(run: HTMLElement) {
  const text = run.firstChild!;
  const words = (text.textContent ?? '').trimEnd().split(' ');
  let offset = 0;
  const starts = words.map((word) => {
    const start = offset;
    offset += word.length + 1;
    return start;
  });
  const range = document.createRange();
  return {
    length: words.length,
    at(index: number) {
      range.setStart(text, starts[index]);
      range.setEnd(text, starts[index] + words[index].length);
      return range.getBoundingClientRect();
    },
  };
}

export function useTextPosition(
  viewport: RefObject<HTMLDivElement | null>,
  sections: Section[],
  word: number,
  layoutVersion: number,
  preferences: ReaderPreferences,
  active: boolean,
  onPosition: (word: number) => void,
  onEnd: (atEnd: boolean) => void,
) {
  const current = useRef(word);
  current.current = word;
  const report = useRef(onPosition);
  report.current = onPosition;
  const flip = preferences.flow === 'flip';

  useLayoutEffect(() => {
    if (!active || !viewport.current) return;
    const view = viewport.current;
    const runs = view.querySelectorAll<HTMLElement>('[data-start]');
    if (!runs.length) return;
    const start = (i: number) => Number(runs[i].dataset.start);
    const offset = () => flip ? view.scrollLeft : view.scrollTop;
    let last = 0;
    let width = 0, height = 0;
    // Display completion independently of the first visible word. Reaching
    // the final screen must not jump the shared audio position to the end.
    function reportEnd() {
      onEnd(!flip && view.scrollTop > 0 && view.scrollTop + view.clientHeight >= view.scrollHeight - 1);
    }
    function restore() {
      if (!view.clientWidth || !view.clientHeight) return;
      width = view.clientWidth;
      height = view.clientHeight;
      const i = Math.max(0, lowerBound(runs.length, (index) => start(index) <= current.current) - 1);
      const frame = view.getBoundingClientRect();
      const run = runs[i];
      const rect = wordRects(run).at(current.current - start(i));
      if (flip) {
        view.scrollLeft = Math.floor((view.scrollLeft + rect.left - frame.left + 1) / width) * width;
      } else {
        // On a chapter jump, include its heading and opening illustration.
        const chapter = run.closest('section')!;
        const top = current.current === start(i) && chapter.querySelector('[data-start]') === run
          ? chapter.getBoundingClientRect().top : rect.top;
        view.scrollTop = current.current === 0 ? 0 : view.scrollTop + top - frame.top - 10;
      }
      last = offset();
      onEnd(false);
    }
    function capture() {
      // A resize, font change or jump may also fire scroll. Only reading
      // activity may overwrite the anchor or produce a new audio checkpoint.
      if (width !== view.clientWidth || height !== view.clientHeight || offset() === last) return;
      last = offset();
      reportEnd();
      if (last <= 0) return report.current(start(0));
      const frame = view.getBoundingClientRect();
      const before = (rect: DOMRect) => flip ? rect.right <= frame.left + 1 : rect.bottom <= frame.top + 2;
      const i = Math.min(runs.length - 1, lowerBound(runs.length, (index) => before(runs[index].getBoundingClientRect())));
      const words = wordRects(runs[i]);
      const n = lowerBound(words.length, (index) => before(words.at(index)));
      report.current(start(i) + Math.min(words.length - 1, n));
    }
    restore();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (width !== view.clientWidth || height !== view.clientHeight) restore();
    });
    observer?.observe(view);
    view.addEventListener('scroll', capture);
    return () => {
      view.removeEventListener('scroll', capture);
      observer?.disconnect();
    };
  }, [viewport, sections, layoutVersion, preferences, active, flip, onEnd]);
}
