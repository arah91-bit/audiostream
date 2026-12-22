import { Cover } from './Cover';
import { CheckCircle2, Star } from 'lucide-react';
import type { CatalogBook } from '@audiostream/shared';
import { formatDuration } from '../api';

interface CatalogCardProps {
  book: CatalogBook;
  onClick: () => void;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
}

/**
 * Universal catalog book card displaying cover art, an in-library checkmark,
 * GraphicAudio badge, and interactive author/series links.
 */
export function CatalogCard({
  book,
  onClick,
  onSelectAuthor,
  onSelectSeries,
}: CatalogCardProps) {
  const primaryAuthor = book.authors[0];
  const primarySeries = book.series[0];

  return (
    <div className="w-full text-left group">
      <button
        type="button"
        onClick={onClick}
        className="w-full text-left cursor-pointer"
      >
        <div className="relative shelf-cover">
          <Cover
            src={book.coverUrl}
            loading="lazy"
            className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
          />
          {book.inLibrary && (
            <span
              aria-label="In library"
              title="In library"
              className="cover-status library top-2 right-2 size-6 rounded-full"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
            </span>
          )}
          {book.progress?.isFinished && (
            <span className="cover-status top-2 left-2 rounded-full px-2 py-0.5">
              Finished
            </span>
          )}
          {book.defaultEdition.isGraphicAudio && (
            <span className="cover-status bottom-2 left-2 rounded-md px-1.5 py-0.5">
              Dramatized
            </span>
          )}
        </div>
        <p className="book-title mt-2.5 line-clamp-2 [overflow-wrap:anywhere]">
          {book.title}
        </p>
      </button>
      {primaryAuthor ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelectAuthor?.(primaryAuthor);
          }}
          className="catalog-meta block max-w-full text-xs text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline truncate text-left cursor-pointer"
        >
          {primaryAuthor}
        </button>
      ) : (
        <p className="text-xs text-[var(--text-secondary)] truncate">
          Unknown Author
        </p>
      )}
      {primarySeries && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelectSeries?.(primarySeries.title);
          }}
          className="catalog-meta block max-w-full text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)] hover:underline truncate text-left mt-0.5 cursor-pointer"
        >
          {primarySeries.title}
          {primarySeries.seq ? ` #${primarySeries.seq}` : ''}
        </button>
      )}
      {(book.rating != null || (book.defaultEdition.minutes ?? 0) > 0) && (
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] mt-0.5">
          {book.rating != null && (
            <span className="inline-flex items-center gap-0.5">
              <Star
                className="w-3 h-3 fill-current text-[var(--accent)]"
                aria-hidden="true"
              />
              <span>{book.rating}</span>
            </span>
          )}
          {book.rating != null && (book.defaultEdition.minutes ?? 0) > 0 && (
            <span aria-hidden="true">·</span>
          )}
          {(book.defaultEdition.minutes ?? 0) > 0 && (
            <span>{formatDuration(book.defaultEdition.minutes! * 60)}</span>
          )}
        </div>
      )}
    </div>
  );
}
