import { readEbook } from '../offline/ebookDownload';
import { lazy, Suspense, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react';
import { Bookmark, BookOpen, ChevronLeft, ChevronRight, Headphones, House, List, Maximize, Minimize, ChevronsDown, Pause, Search, X, Type, Undo2 } from 'lucide-react';
import { passageSections, type EbookChapter, type EbookImport } from '@audiostream/shared';
import { api } from '../api';
import { ReaderAppearance } from './ReaderAppearance';
import ReaderSpeed from './ReaderSpeed';
import { useReaderControls } from './useReaderControls';
import { ReaderText, useTextPosition } from './ReaderTextViewport';
import { fonts, loadReaderValue, palettes, readReaderPreferences, saveReaderValue } from './readerPreferences';
import './ebook-reader.css';

const PdfPages = lazy(() => import('./PdfPages'));
type Panel = 'Settings' | 'Contents' | 'Pages' | 'Find in book' | 'Bookmarks';
type BookmarkEntry = { word: number; addedAt: number };
type Section = ReturnType<typeof passageSections>[number];

function sectionIndex(sections: Section[], word: number) {
  const next = sections.findIndex((section) => section.start > word);
  return Math.max(0, (next === -1 ? sections.length : next) - 1);
}

function findPassages(sections: Section[], query: string) {
  const search = query.trim().normalize('NFC').toLowerCase();
  if (!search) return [];
  const results: { word: number; chapter: string; text: string }[] = [];
  for (const section of sections) {
    for (const paragraph of section.paragraphs) {
      const text = paragraph.words.join(' ').normalize('NFC');
      const index = text.toLowerCase().indexOf(search);
      if (index < 0) continue;
      const prefix = text.slice(0, index).trimEnd();
      const word = paragraph.start + (prefix.match(/\s+/g)?.length ?? 0)
        + Number(Boolean(prefix) && /\s/.test(text[index - 1] ?? ''));
      const from = Math.max(0, index - 42);
      const to = Math.min(text.length, index + search.length + 56);
      results.push({
        word, chapter: section.title,
        text: `${from ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`,
      });
      if (results.length === 60) return results;
    }
  }
  return results;
}

function VolumePicker({ item, volumes, onSelect }: {
  item: EbookImport;
  volumes: EbookImport[];
  onSelect: (item: EbookImport) => void;
}) {
  const current = item.volume!;
  const available = new Map<number, EbookImport>();
  for (const entry of volumes) {
    const v = entry.volume;
    if (v?.parentId === current.parentId && entry.book.libraryItemId === item.book.libraryItemId &&
        v.total === current.total && v.number >= 1 && v.number <= v.total && entry.status === 'ready' && entry.asset) {
      available.set(v.number, entry);
    }
  }
  available.set(current.number, item);
  const options = [];
  let next = 1;
  for (const number of [...available.keys()].sort((a, b) => a - b)) {
    if (number > next) options.push(missing(next, number - 1));
    const entry = available.get(number)!;
    options.push(<option key={number} value={number}>Volume {number} · {entry.book.title}</option>);
    next = number + 1;
  }
  if (next <= current.total) options.push(missing(next, current.total));
  function missing(start: number, end: number) {
    return <option key={start} disabled value={start}>
      {start === end ? 'Volume ' + start : 'Volumes ' + start + '–' + end} unavailable
    </option>;
  }
  const partial = available.size < current.total;
  return (
    <div className="reader-volume">
      <h1 className="sr-only">{item.book.title}</h1>
      <select aria-label="Volume" aria-describedby={partial ? 'reader-availability' : undefined}
        value={current.number} title={item.book.title} onChange={event => {
          const selected = available.get(Number(event.target.value));
          if (selected && selected !== item) onSelect(selected);
        }}>
        {options}
      </select>
      {partial && <small id="reader-availability">{available.size} of {current.total} available</small>}
    </div>
  );
}

export function EbookReader({ ref, item, downloadId, listenerId, initialWord, syncing, onPosition, onHome, onListen, onFullscreenChange,
  volumes, onSelectVolume }: {
  ref?: Ref<{ dismiss: () => boolean }>;
  item: EbookImport;
  volumes?: EbookImport[];
  onSelectVolume?: (item: EbookImport) => void;
  listenerId: string;
  downloadId?: string;
  initialWord?: number;
  syncing?: boolean;
  onPosition?: (word: number) => void;
  onHome: () => void;
  onListen?: () => void;
  onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const id = item.book.id;
  const format = item.asset?.format;
  const identity = [listenerId, id, item.asset?.revision];
  const resumeKey = JSON.stringify(['ebook-word', ...identity]);
  const preferencesKey = JSON.stringify(['reader-appearance', listenerId]);
  const bookmarksKey = JSON.stringify(['reader-bookmarks', ...identity]);
  const [preferences, setPreferences] = useState(() => readReaderPreferences(preferencesKey));
  const [bookmarks, setBookmarks] = useState<BookmarkEntry[]>(() => {
    const saved = loadReaderValue(bookmarksKey);
    return Array.isArray(saved) ? saved.filter((entry) => Number.isSafeInteger(entry?.word) &&
      entry.word >= 0 && Number.isFinite(entry.addedAt)).slice(0, 200) : [];
  });
  const [chapters, setChapters] = useState<EbookChapter[]>([]);
  const [failed, setFailed] = useState(false);
  const [position, setPosition] = useState(() => {
    if (initialWord !== undefined) return initialWord;
    const saved = loadReaderValue(resumeKey);
    return typeof saved === 'number' && Number.isSafeInteger(saved) && saved >= 0 ? saved : null;
  });
  const [retry, setRetry] = useState(0);
  const [speedRead, setSpeedRead] = useState(false);
  const [pdfCanSpeed, setPdfCanSpeed] = useState(false);
  const [running, setRunning] = useState(false);
  const [page, setPage] = useState({ number: 1, total: 0 });
  const pdfRef = useRef<{ goTo: (page: number) => void }>(null);
  const onPage = useCallback((number: number, total: number) => setPage({ number, total }), []);
  const pdf = format === 'pdf';
  const pageKey = JSON.stringify(['ebook-position', ...identity]);
  // Older readers used either the chapter key or the word key for PDF pages.
  const [pdfKey] = useState(() => pdf && loadReaderValue(resumeKey) !== null ? resumeKey : pageKey);
  const [legacyChapter] = useState(() => {
    const saved = loadReaderValue(pageKey);
    return typeof saved === 'number' && Number.isSafeInteger(saved) && saved >= 0 ? saved : 0;
  });
  const [panel, setPanel] = useState<Panel | null>(null);
  const [layoutVersion, restoreLayout] = useState(0);
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [returnWord, setReturnWord] = useState<number | null>(null);
  const panelRef = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ x: number; y: number } | null>(null);
  const { shell, expand, fullscreen, controls, scrolling, hint, pause, resumeReading, toggleScroll, toggleControls,
    enterFullscreen, exitFullscreen } = useReaderControls(viewport, preferences.scrollSpeed, onFullscreenChange);

  useEffect(() => {
    if (pdf) return;
    const controller = new AbortController();
    const source = downloadId
      ? readEbook(listenerId, downloadId, item).then((response) => response.json())
      : api.ebookChapters(id, controller.signal);
    void source
      .then(({ chapters }) => {
        if (controller.signal.aborted) return;
        if (chapters.length) setChapters(chapters);
        else setFailed(true);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [pdf, id, retry, downloadId, listenerId, item]);

  const loadPdf = useCallback(async () => {
    const response = await readEbook(listenerId, downloadId!, item);
    return new Uint8Array(await response.arrayBuffer());
  }, [downloadId, listenerId, item]);

  const sections = useMemo(() => passageSections(chapters), [chapters]);
  const words = useMemo(() => sections.flatMap((chapter) => chapter.paragraphs.flatMap((part) => part.words)), [sections]);
  const start = sections[Math.min(legacyChapter, sections.length - 1)]?.start ?? 0;
  const word = Math.max(0, Math.min(words.length - 1, position ?? start));
  const cursor = useRef(word);
  cursor.current = word;
  const chapter = sectionIndex(sections, word);
  const current = sections[chapter];
  const ready = !syncing && (pdf ? page.total > 0 : Boolean(current));
  const flip = !pdf && !speedRead && preferences.flow === 'flip';
  // CSS column pagination becomes expensive on large books. Page one chapter
  // at a time, but keep a single continuous surface in vertical mode.
  const visibleSections = useMemo(() => flip && current ? [current] : sections, [flip, current, sections]);
  const [atEnd, setAtEnd] = useState(false);
  const finalPage = atEnd && !flip && !pdf && !speedRead;
  const displayChapter = finalPage ? sections.length - 1 : chapter;
  const progress = finalPage ? 100 : pdf ? Math.round(page.number * 100 / (page.total || 1)) :
    Math.round(100 * word / Math.max(1, words.length - 1));
  const results = useMemo(() => findPassages(sections, submittedQuery), [sections, submittedQuery]);
  const [paper, ink, line, accent] = palettes[preferences.palette];

  useLayoutEffect(() => {
    if (initialWord !== undefined) {
      setPosition(initialWord);
      restoreLayout((n) => n + 1);
    }
  }, [initialWord]);

  const place = useCallback((value: number) => {
    const next = Math.max(0, Math.min(Math.max(0, words.length - 1), value));
    if (next === cursor.current) return;
    cursor.current = next;
    setPosition(next);
    saveReaderValue(resumeKey, next);
    onPosition?.(next);
  }, [words.length, resumeKey, onPosition]);

  useTextPosition(viewport, visibleSections, word, layoutVersion, preferences, ready && !pdf && !speedRead, place, setAtEnd);

  useLayoutEffect(() => {
    if (!panel) {
      viewport.current?.focus({ preventScroll: true });
      return;
    }
    const dialog = panelRef.current!;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLElement>('[aria-current]')?.scrollIntoView?.({ block: 'nearest' });
    return () => dialog.close?.();
  }, [panel]);

  useImperativeHandle(ref, () => ({
    dismiss() {
      if (panel) setPanel(null);
      else if (running) setRunning(false);
      else if (speedRead) setSpeedRead(false);
      else if (scrolling) pause();
      else if (fullscreen) exitFullscreen();
      else return false;
      return true;
    },
  }));

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (panel || running) return;
      if (event.key === 'Escape') {
        if (scrolling || (fullscreen && !controls)) pause();
        else if (fullscreen) exitFullscreen();
        else if (speedRead) setSpeedRead(false);
      } else if (fullscreen && !controls && event.key === 'Tab') {
        pause();
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [fullscreen, controls, scrolling, pause, exitFullscreen, panel, running, speedRead]);

  function appearance(next: typeof preferences) {
    setPreferences(next);
    saveReaderValue(preferencesKey, next);
  }

  function openPanel(next: Panel) {
    pause();
    setPanel(next);
  }

  const goTo = useCallback((mark: number, remember: boolean) => {
    resumeReading();
    if (remember) {
      const origin = cursor.current;
      setReturnWord((previous) => previous ?? origin);
    }
    place(mark);
    restoreLayout((counter) => counter + 1);
    setPanel(null);
  }, [resumeReading, place]);

  const linkedPassage = useCallback((path: string, fragment: string) => {
    const section = sections.find((entry) => entry.epub?.path === path);
    if (!section) return;
    const locator = section.epub?.anchors.find((anchor) => anchor.fragment === fragment)?.position;
    const paragraph = locator ? section.paragraphs[locator.paragraph] : undefined;
    goTo(paragraph && locator ? paragraph.start + Math.min(locator.word, paragraph.words.length - 1) : section.start, true);
  }, [goTo, sections]);

  function updateBookmarks(next: BookmarkEntry[]) {
    setBookmarks(next);
    saveReaderValue(bookmarksKey, next);
  }

  function turn(step: number) {
    const view = viewport.current;
    if (!view) return;
    resumeReading();
    if (flip) {
      const next = (Math.round(view.scrollLeft / view.clientWidth) + step) * view.clientWidth;
      if (next < 0 && chapter > 0) goTo(current.start - 1, false);
      else if (next >= view.scrollWidth - 1 && sections[chapter + 1]) goTo(sections[chapter + 1].start, false);
      else view.scrollLeft = next;
    } else if (pdf) pdfRef.current?.goTo(page.number + step);
    else if (sections[displayChapter + step]) goTo(sections[displayChapter + step].start, false);
  }

  const style = {
    '--reader-paper': paper, '--reader-ink': ink, '--reader-line': line, '--reader-accent': accent,
    '--reader-font': fonts[preferences.font], '--reader-size': `${preferences.size}px`,
    '--reader-weight': preferences.weight, '--reader-spacing': preferences.spacing,
    '--reader-margin': `${preferences.margin}px`, '--reader-align': preferences.align,
  } as CSSProperties;
  const marked = bookmarks.some((mark) => mark.word === word);
  const unit = flip || pdf ? 'page' : 'chapter';
  const visible = (controls || speedRead) && !running;
  const speedProps = {
    running, wpm: preferences.wpm, onRunningChange: setRunning,
    onPace: (wpm: number) => appearance({ ...preferences, wpm }),
    onExit: () => { setRunning(false); setSpeedRead(false); },
  };

  return (
    <section ref={shell} aria-label="Ebook reader" className="reader-shell" data-fullscreen={fullscreen} data-palette={preferences.palette} style={style}>
      {visible && (
        <header className="reader-toolbar">
          {!fullscreen && <button type="button" aria-label="Home" onClick={onHome}><House /><span>Home</span></button>}
          {item.volume && volumes && onSelectVolume
            ? <VolumePicker item={item} volumes={volumes} onSelect={onSelectVolume} />
            : <h1 title={item.book.title}>{item.book.title}</h1>}
          {!fullscreen && onListen && <button type="button" aria-label="Listen" onClick={onListen} disabled={syncing}><Headphones /><span>Listen</span></button>}
          <button type="button" ref={expand} className="reader-expand" onClick={fullscreen ? exitFullscreen : enterFullscreen}>
            {fullscreen ? <><Minimize /> Exit fullscreen</> : <><Maximize /> Fullscreen</>}
          </button>
        </header>
      )}
      {fullscreen && !visible && !running && (
        <button className="sr-only" type="button" onFocus={pause} onClick={pause}>Show reader controls</button>
      )}
      <div className="reader-text-frame" data-flow={flip ? 'flip' : 'scroll'}>
        <div className="reader-text-viewport" ref={viewport} tabIndex={0}
          aria-label={pdf ? 'PDF pages' : 'Book text'} data-word-position={pdf ? undefined : word}
          onKeyDown={(event) => {
            if (speedRead || event.target !== event.currentTarget) return;
            if (scrolling) {
              pause();
              if (['Enter', ' '].includes(event.key)) { event.preventDefault(); return; }
            }
            if (fullscreen && event.key === 'Enter') toggleControls();
            if ((flip || pdf) && ['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(event.key)) {
              event.preventDefault();
              turn(event.key === 'ArrowLeft' || event.key === 'PageUp' ? -1 : 1);
            }
          }}
          onWheel={() => { if (scrolling) pause(); }}
          onPointerDown={(event) => {
            gesture.current = { x: event.clientX, y: event.clientY };
          }}
          onPointerCancel={() => { gesture.current = null; if (scrolling) pause(); }}
          onPointerUp={(event) => {
            const start = gesture.current;
            if (!start || !flip || event.pointerType === 'mouse') return;
            const delta = event.clientX - start.x;
            if (Math.abs(delta) > 45 && Math.abs(delta) > Math.abs(event.clientY - start.y)) turn(delta < 0 ? 1 : -1);
          }}
          onClick={(event) => {
            const start = gesture.current;
            gesture.current = null;
            if (speedRead || !(event.target instanceof Element) || event.target.closest('button, a')) return;
            if (start && Math.hypot(start.x - event.clientX, start.y - event.clientY) >= 8) return;
            if (!window.getSelection()?.toString()) toggleControls();
            else if (scrolling) pause();
          }}>
          {syncing ? <p role="status" className="reader-status">Finding your passage…</p> : pdf ? (
            <Suspense fallback={<p role="status" className="reader-status">Opening PDF…</p>}>
              <PdfPages ref={pdfRef} loadData={downloadId ? loadPdf : undefined}
                initialFraction={initialWord} onPosition={onPosition} url={`/api/ebooks/file?id=${encodeURIComponent(id)}`} resumeKey={pdfKey}
                viewport={viewport} zoom={preferences.zoom} onPage={onPage} speedRead={speedRead}
                onSpeedAvailability={setPdfCanSpeed} {...speedProps} onExitSpeed={speedProps.onExit} />
            </Suspense>
          ) : failed ? (
            <p role="alert" className="reader-status">Could not open this ebook.{' '}
              <button type="button" className="underline" onClick={() => { setFailed(false); setRetry(retry + 1); }}>Try again</button>
            </p>
          ) : !current ? <p role="status" className="reader-status">Opening ebook…</p> :
            speedRead ? <ReaderSpeed words={words} word={word} onMove={(delta) => place(word + delta)} {...speedProps} /> :
            <ReaderText sections={visibleSections} firstSection={flip ? chapter : 0} bookId={id} onLinkedPassage={linkedPassage} />}
        </div>
        {hint && !controls && !speedRead && <p role="status" className="reader-hint">Tap the page for controls</p>}
      </div>
      {ready && visible && !speedRead && (
        <footer className="reader-footer">
          <div className="reader-progress" role="progressbar" aria-label="Book progress" aria-valuenow={progress}>
            <div style={{ width: progress + '%' }} />
          </div>
          <div className="reader-location">
            <button type="button" aria-label={`Previous ${unit}`} disabled={!flip && (pdf ? page.number === 1 : displayChapter === 0)}
              onClick={() => turn(-1)}><ChevronLeft /></button>
            {returnWord !== null && <button type="button" className="reader-return" aria-label="Return to previous place"
              onClick={() => { goTo(returnWord, false); setReturnWord(null); }}><Undo2 /> Return</button>}
            <button type="button" className="reader-contents" aria-label={pdf ? `Page ${page.number} of ${page.total}, ${progress}%, Pages` : `${sections[displayChapter].title}, ${progress}%, Contents`}
              onClick={() => openPanel(pdf ? 'Pages' : 'Contents')}>
              <List /><span>{pdf ? `Page ${page.number} of ${page.total}` : sections[displayChapter].title}</span>
              <small>{progress}%</small>
            </button>
            <button type="button" aria-label={`Next ${unit}`} disabled={!flip && (pdf ? page.number === page.total : displayChapter === sections.length - 1)}
              onClick={() => turn(1)}><ChevronRight /></button>
          </div>
          <div className="reader-dock">
            {!pdf && <>
              <button type="button" aria-label="Find in book" onClick={() => openPanel('Find in book')}><Search />Find</button>
              <button type="button" onClick={() => openPanel('Bookmarks')}><Bookmark fill={marked ? 'currentColor' : 'none'} />Bookmarks</button>
            </>}
            {!flip && <button type="button" aria-pressed={scrolling} onClick={toggleScroll}>
              {scrolling ? <><Pause />Pause scroll</> : <><ChevronsDown />Auto-scroll</>}
            </button>}
            {(!pdf || pdfCanSpeed) && <button type="button" onClick={() => { pause(); setSpeedRead(true); }}><BookOpen />Speed Read</button>}
            <button type="button" aria-label="Reader settings" onClick={() => openPanel('Settings')}><Type />Settings</button>
          </div>
        </footer>
      )}
      {panel && (
        <dialog ref={panelRef} className="reader-panel" aria-labelledby="reader-panel-title"
          onCancel={(event) => { event.preventDefault(); setPanel(null); }}
          onClick={(event) => { if (event.target === event.currentTarget) setPanel(null); }}>
          <section className="reader-panel-content">
            <header><h2 id="reader-panel-title">{panel}</h2>
              <button type="button" aria-label="Close reader panel" className="reader-control" onClick={() => setPanel(null)}><X size={18} /></button>
            </header>
            {panel === 'Settings' && <ReaderAppearance preferences={preferences} pdf={pdf} onChange={appearance} />}
            {panel === 'Pages' && <form className="reader-search" onSubmit={(event) => {
              event.preventDefault();
              resumeReading();
              pdfRef.current?.goTo(Number(new FormData(event.currentTarget).get('page')));
              setPanel(null);
            }}>
              <label htmlFor="reader-page">Page number</label>
              <input id="reader-page" name="page" type="number" min={1} max={page.total} required defaultValue={page.number} />
              <button type="submit" className="reader-control">Go to page</button>
            </form>}
            {panel === 'Contents' && (
              <ol className="reader-results">
                {sections.map((entry, index) => (
                  <li key={entry.start}><button type="button" aria-current={index === displayChapter ? 'location' : undefined}
                    onClick={() => goTo(entry.start, false)}><span>{index + 1}. {entry.title}</span></button></li>
                ))}
              </ol>
            )}
            {panel === 'Find in book' && (
              <>
                <form className="reader-search" onSubmit={(event) => { event.preventDefault(); setSubmittedQuery(query.trim()); }}>
                  <label className="sr-only" htmlFor="reader-search">Search book text</label>
                  <input autoFocus id="reader-search" type="search" placeholder="Word or phrase" value={query}
                    maxLength={180} onChange={(event) => setQuery(event.target.value)} />
                  <button type="submit" className="reader-control" disabled={!query.trim()}>Find</button>
                </form>
                {submittedQuery && <p role="status">{results.length ? `${results.length === 60 ? 'First ' : ''}${results.length} matches` : 'No matches found.'}</p>}
                <ul className="reader-results">
                  {results.map((entry) => (
                    <li key={entry.word}><button type="button" onClick={() => goTo(entry.word, true)}>
                      <small>{entry.chapter}</small><span>{entry.text}</span>
                    </button></li>
                  ))}
                </ul>
              </>
            )}
            {panel === 'Bookmarks' && (
              <>
                <button type="button" className="reader-control" disabled={marked}
                  onClick={() => updateBookmarks([{ word, addedAt: Date.now() }, ...bookmarks].slice(0, 200))}>
                  <Bookmark size={16} /> {marked ? 'Place bookmarked' : 'Bookmark this place'}
                </button>
                {bookmarks.length === 0 && <p>No bookmarks yet.</p>}
                <ul className="reader-results">
                  {bookmarks.map((mark) => (
                    <li key={mark.word} className="reader-bookmark">
                      <button type="button" onClick={() => goTo(mark.word, true)}>
                        <small>{sections[sectionIndex(sections, mark.word)]?.title}</small>
                        <span>{words.slice(mark.word, mark.word + 11).join(' ')}</span>
                      </button>
                      <button type="button" className="reader-control" aria-label={`Remove bookmark at ${Math.round(100 * mark.word / words.length)}%`}
                        onClick={() => updateBookmarks(bookmarks.filter((entry) => entry.word !== mark.word))}><X size={16} /></button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        </dialog>
      )}
    </section>
  );
}
