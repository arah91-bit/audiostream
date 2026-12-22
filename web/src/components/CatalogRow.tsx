import { getEditionLibraryItemId, type CatalogBook, type Edition } from '@audiostream/shared';
import { formatDuration } from '../api';
import { Cover } from './Cover';
import { listenedPercent } from '../playbackDisplay';

export interface Filters {
  scope: 'all' | 'library';
  progress: string;
  device: boolean;
  narrator: string;
  series: string;
  length: string;
}

export const noFilters: Filters = {scope:'all', progress:'', device:false, narrator:'', series:'', length:''};

export function recordingFor(book: CatalogBook, filters: Filters, local: Set<string>): Edition | undefined {
  const editions = [book.defaultEdition, ...book.editions.filter(e => e.primaryAsin !== book.defaultEdition.primaryAsin)];
  const contains = (value: string, text: string) => value.toLowerCase().includes(text.trim().toLowerCase());
  if (filters.series && !book.series.some(s => contains(s.title, filters.series))) return;
  return editions.find(edition => {
    const id = getEditionLibraryItemId(book, edition);
    if (filters.scope === 'library' && !id && (!book.inLibrary || editions.length > 1)) return false;
    if (filters.device && (!id || !local.has(id))) return false;
    const state = id && id === book.libraryItemId ? book.progress : null;
    const progress = state?.isFinished ? 'Finished' : state?.currentTime ? 'In progress' : 'Unstarted';
    if (filters.progress && (!id || filters.progress !== progress)) return false;
    if (filters.narrator && !edition.narrators.some(n => contains(n, filters.narrator))) return false;
    const length = !edition.minutes ? '' : edition.minutes < 300 ? 'Under 5 hours' : edition.minutes <= 600 ? '5–10 hours' : 'Over 10 hours';
    return !filters.length || filters.length === length;
  });
}

export function CatalogRow({ book, onClick, onSelectAuthor, onSelectSeries, status, volume, paired }: {
  book: CatalogBook; onClick: () => void; onSelectAuthor: (name:string) => void;
  onSelectSeries: (name:string) => void; status?: string; volume?: string; paired?: boolean;
}) {
  const edition = book.defaultEdition;
  const id = getEditionLibraryItemId(book, edition);
  const progress = id && book.libraryItemId === id ? book.progress : undefined;
  return <article className="catalog-row">
    <div className="relative flex w-full gap-3 text-left">
      <Cover src={edition.coverUrl ?? book.coverUrl} className="rounded-xl object-cover size-20 shrink-0" loading="lazy" />
      <span className="space-y-1 min-w-0">
        {volume && <span className="block text-xs font-bold text-[var(--accent)]">Volume {volume}</span>}
        <button type="button" className="catalog-open block font-bold leading-tight" onClick={onClick}>
          <span className="line-clamp-2">{book.title}</span>
        </button>
        <span className="block text-xs text-[var(--text-secondary)]">
          {edition.narrators.length > 0 && 'Narrated by ' + edition.narrators.join(', ') + ' · '}
          {edition.isGraphicAudio && 'Dramatized · '}{edition.minutes ? formatDuration(edition.minutes * 60) : 'Length unknown'}
        </span>
        <span className="block text-xs font-semibold text-[var(--accent)]">
          {status || (id ? 'In Library' : 'On Demand')}
          {progress && (progress.isFinished ? <> · <span>Finished</span></> : ' · ' + listenedPercent(progress.currentTime, progress.duration) + '%')}
          {paired && ' · Read along'}
        </span>
      </span>
    </div>
    <div className="flex flex-wrap gap-x-3 text-xs text-[var(--text-secondary)]">
      {book.authors.map(author => <button type="button" key={author} onClick={() => onSelectAuthor(author)}>{author}</button>)}
      {book.series.map(series => <button type="button" key={series.title} onClick={() => onSelectSeries(series.title)}>
        {series.title}{series.seq ? ' #' + series.seq : ''}
      </button>)}
    </div>
  </article>;
}
