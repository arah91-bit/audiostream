import { projectPoint, type ResumePoint } from '@audiostream/shared';
import {
  useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type Ref, type RefObject,
} from 'react';
import ReaderSpeed from './ReaderSpeed';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { loadReaderValue, saveReaderValue } from './readerPreferences';

GlobalWorkerOptions.workerSrc = worker;

type PdfPage = Awaited<ReturnType<PDFDocumentProxy['getPage']>>;

async function orderedPageWords(page: PdfPage): Promise<string[]> {
  const { items } = await page.getTextContent();
  const text = items.flatMap((item) => 'str' in item && item.str.trim() ? [item] : []);
  if (text.length < 3 || text.some((item) => item.dir !== 'ltr')) return [];
  let previous: (typeof text)[number] | undefined;
  for (const item of text) {
    const [a, b, c, d, x, y] = item.transform;
    if (a <= 0 || d <= 0 || Math.abs(b) > .5 || Math.abs(c) > .5) return [];
    if (previous) {
      const px = previous.transform[4], py = previous.transform[5];
      const baseline = Math.max(2, Math.min(item.height, previous.height) / 2);
      // Reject scrambled baselines and large same-row gaps, as in multi-column layouts.
      if (y > py + baseline || (Math.abs(y - py) <= baseline &&
        (x < px - baseline || x - (px + previous.width) > page.view[2] * .10))) return [];
    }
    previous = item;
  }
  const words = text.flatMap((item) => item.str.trim().split(/\s+/u));
  return words.length >= 12 ? words : [];
}

function PageCanvas({ pdf, page, onMeasure, url }: {
  pdf: PDFDocumentProxy;
  page: number;
  onMeasure: (page: number, ratio: number) => void;
  url: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let stopRender: (() => void) | undefined;
    void pdf.getPage(page).then(async (data) => {
      if (cancelled || !canvas.current) return;
      const element = canvas.current;
      const base = data.getViewport({ scale: 1 });
      onMeasure(page, base.height / base.width);
      const viewport = data.getViewport({ scale: 1800 / Math.max(base.width, base.height) });
      element.width = Math.ceil(viewport.width);
      element.height = Math.ceil(viewport.height);
      const render = data.render({ canvas: element, viewport });
      stopRender = () => {
        render.cancel();
        data.cleanup();
        element.width = element.height = 0;
      };
      await render.promise;
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; stopRender?.(); };
  }, [pdf, page, onMeasure]);

  if (failed) return <p role="alert">Could not display page {page}. <a className="underline" href={url}>Download PDF</a></p>;
  return <canvas ref={canvas} aria-label={`Page ${page} of ${pdf.numPages}`} className="block size-full object-contain" />;
}

// Offsets hold one entry per page plus the end of the document.
function pageAt(offsets: number[], y: number) {
  let first = 0, last = offsets.length - 1;
  while (last - first > 1) {
    const mid = Math.floor((first + last) / 2);
    if (offsets[mid] <= y) first = mid;
    else last = mid;
  }
  return first + 1;
}

const gap = 12;

export default function PdfPages({ url, initialOffset, initialAudio, initialPageWord, onMove, loadData, resumeKey, viewport, zoom, ref, onPage, speedRead, running, wpm,
  onSpeedAvailability, onRunningChange, onPace, onExitSpeed }: {
  url: string;
  resumeKey: string;
  initialOffset?: number;
  initialPageWord?: number;
  onMove?: (point: ResumePoint) => void;
  initialAudio?: ResumePoint;
  loadData?: () => Promise<ArrayBuffer>;
  viewport: RefObject<HTMLDivElement | null>;
  zoom: number;
  ref: Ref<{ goTo: (page: number) => void }>;
  onPage: (page: number, total: number) => void;
  speedRead: boolean;
  running: boolean;
  wpm: number;
  onSpeedAvailability: (ready: boolean) => void;
  onRunningChange: (running: boolean) => void;
  onPace: (wpm: number) => void;
  onExitSpeed: () => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(() => {
    if (initialOffset !== undefined) return initialOffset + 1;
    const saved = loadReaderValue(resumeKey);
    return typeof saved === 'number' && Number.isSafeInteger(saved) ? Math.max(1, saved) : 1;
  });
  const restoredWord = useRef(initialPageWord);
  const [pageWords, setPageWords] = useState<string[]>([]);
  const [word, setWord] = useState(0);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [ratios, setRatios] = useState(new Map<number, number>());
  const [range, setRange] = useState({ first: 1, last: 0 });
  const position = useRef({ page, fraction: 0 });
  const lastTop = useRef(0);
  const total = pdf?.numPages ?? 0;
  const current = Math.min(total, page);

  useEffect(() => {
    let task: ReturnType<typeof getDocument> | undefined;
    let active = true;
    async function open() {
      const source = loadData ? { data: await loadData() } : { url, withCredentials: true };
      if (!active) return;
      task = getDocument({ ...source, enableXfa: false });
      const document = await task.promise;
      if (!active) return;
      const first = await document.getPage(1);
      if (!active) return;
      const { width, height } = first.getViewport({ scale: 1 });
      setRatios(new Map([[1, height / width]]));
      const offset = initialAudio && projectPoint(initialAudio, document.numPages, []);
      if (offset !== undefined) {
        const resume = Math.min(document.numPages, Math.floor(offset) + 1);
        position.current = { page: resume, fraction: 0 };
        setPage(resume);
      }
      setPdf(document);
    }
    void open().catch(() => { if (active) setFailed(true); });
    return () => { active = false; void task?.destroy().catch(() => {}); };
  }, [url, loadData, initialAudio]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [viewport]);

  // Estimate unopened pages from the first page, then refine mixed page sizes
  // as they enter view. Reapply the same page and fraction after each reflow.
  const width = Math.floor(size.width * zoom / 100);
  const offsets = useMemo(() => {
    const tops = [0];
    for (let i = 1; i <= total; i++) {
      const ratio = ratios.get(i) ?? ratios.get(1)!;
      tops.push(tops[i - 1] + Math.max(100, Math.round(width * ratio)) + gap);
    }
    return tops;
  }, [width, total, ratios]);
  const onMeasure = useCallback((number: number, ratio: number) => {
    setRatios((old) => (old.get(number) ?? old.get(1)) === ratio ? old : new Map(old).set(number, ratio));
  }, []);

  const updateRange = useCallback((top: number) => {
    const first = Math.max(1, pageAt(offsets, top) - 1);
    const last = Math.min(total, pageAt(offsets, top + size.height) + 1);
    setRange((old) => old.first === first && old.last === last ? old : { first, last });
  }, [offsets, size.height, total]);

  const jump = useCallback((number: number, fraction = 0) => {
    const element = viewport.current;
    if (!element || !total || !Number.isSafeInteger(number) || speedRead) return;
    const next = Math.min(total, Math.max(1, number));
    const top = offsets[next - 1];
    position.current = { page: next, fraction };
    element.scrollTop = top + fraction * (offsets[next] - top);
    lastTop.current = element.scrollTop;
    updateRange(element.scrollTop);
    setPage(next);
  }, [viewport, total, speedRead, offsets, updateRange]);

  useImperativeHandle(ref, () => ({ goTo: (number) => jump(number) }), [jump]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !total || !width || speedRead) return;
    jump(position.current.page, position.current.fraction);
    const onScroll = () => {
      const top = Math.max(0, element.scrollTop);
      // Ignore horizontal pans and our own restores. Several short pages
      // near the end may share a single, browser-clamped scroll position.
      if (top === lastTop.current) return;
      lastTop.current = top;
      updateRange(top);
      const atEnd = top > 0 && top + element.clientHeight >= offsets[total] - gap - 1;
      const next = atEnd ? total : pageAt(offsets, top + .5);
      const start = offsets[next - 1];
      position.current = { page: next, fraction: Math.max(0, (top - start) / (offsets[next] - start)) };
      setPage(next);
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => element.removeEventListener('scroll', onScroll);
  }, [viewport, total, width, speedRead, jump, offsets, updateRange]);

  const reportPage = useEffectEvent(onPage);
  const reportSpeedAvailability = useEffectEvent(onSpeedAvailability);
  useEffect(() => {
    if (!pdf) return;
    reportPage(current, pdf.numPages);
    saveReaderValue(resumeKey, current);
    let cancelled = false;
    setPageWords([]);
    reportSpeedAvailability(false);
    void pdf.getPage(current).then(orderedPageWords).then((words) => {
      if (cancelled) return;
      const saved = loadReaderValue(resumeKey + ':speed');
      const point = saved && typeof saved === 'object' ? saved as { page?: number; word?: number } : null;
      const at = restoredWord.current ?? (point?.page === current && Number.isSafeInteger(point.word) ? point.word! : 0);
      restoredWord.current = undefined;
      setWord(Math.max(0, Math.min(at, words.length - 1)));
      setPageWords(words);
      reportSpeedAvailability(words.length > 0);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [pdf, current, resumeKey]);

  function moveWord(delta: number) {
    const next = Math.max(0, Math.min(pageWords.length - 1, word + delta));
    if (word === next) return;
    setWord(next);
    onMove?.({ offset: current - 1, total, changedAt: Date.now(), pageWord: { index: next, count: pageWords.length } });
    saveReaderValue(resumeKey + ':speed', { page: current, word: next });
  }

  if (failed) return <p role="alert">Could not display this PDF. <a className="underline" href={url}>Download PDF</a></p>;
  if (!pdf) return <p role="status" className="reader-status">Opening PDF…</p>;
  if (speedRead && pageWords.length) {
    return <ReaderSpeed words={pageWords} word={word} running={running} wpm={wpm} onMove={moveWord}
      onRunningChange={onRunningChange} onPace={onPace} onExit={onExitSpeed} />;
  }

  return (
    <div className="relative mx-auto [overflow-anchor:none]" style={{ width, height: offsets[total] - gap }}>
      {Array.from({ length: range.last - range.first + 1 }, (_, index) => {
        const number = range.first + index;
        const top = offsets[number - 1];
        return (
          <div key={number} className="absolute w-full" style={{ top, height: offsets[number] - top - gap }}>
            <PageCanvas pdf={pdf} page={number} onMeasure={onMeasure} url={url} />
          </div>
        );
      })}
    </div>
  );
}
