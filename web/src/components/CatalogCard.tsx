import { CheckCircle2, Star } from 'lucide-react';
import type { CatalogBook } from '@audiostream/shared';
import { formatDuration } from '../api';

interface CatalogCardProps {
  book: CatalogBook;
  onClick: () => void;
  onSelectAuthor?: (author: string) => void;
  onSelectSeries?: (seriesTitle: string) => void;
  personalRating?: number | null;
}

/**
 * Universal catalog book card displaying cover art, subtle green inLibrary checkmark,
 * GraphicAudio badge, personal star rating, and interactive author/series links.
 */
export function CatalogCard({
  book,
  onClick,
  onSelectAuthor,
  onSelectSeries,
  personalRating = null,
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
        <div className="relative aspect-square rounded-2xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)]">
          <img
            src={book.coverUrl ?? '/icon.svg'}
            alt={book.title}
            loading="lazy"
            className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
          />
          {book.inLibrary && (
            <span
              aria-label="In library"
              title="In library"
              className="absolute top-2 right-2 w-6 h-6 rounded-full bg-emerald-950/90 border border-emerald-500/50 text-emerald-400 flex items-center justify-center shadow-sm backdrop-blur"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
            </span>
          )}
          {book.progress?.isFinished && (
            <span className="absolute top-2 left-2 rounded-full bg-sky-950/90 border border-sky-400/40 px-2 py-0.5 text-[10px] font-semibold text-sky-200 backdrop-blur">
              Finished
            </span>
          )}
          {book.defaultEdition.isGraphicAudio && (
            <span className="absolute bottom-2 left-2 rounded-md bg-purple-950/90 border border-purple-400/40 px-1.5 py-0.5 text-[10px] font-semibold text-purple-200 backdrop-blur">
              GA
            </span>
          )}
        </div>
        <p className="text-sm font-semibold text-[var(--text-primary)] mt-2 truncate">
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
          className="block max-w-full text-xs text-[var(--text-secondary)] hover:text-[var(--accent)] hover:underline truncate text-left cursor-pointer"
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
          className="block max-w-full text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)] hover:underline truncate text-left mt-0.5 cursor-pointer"
        >
          {primarySeries.title}
          {primarySeries.seq ? ` #${primarySeries.seq}` : ''}
        </button>
      )}
      {(personalRating != null || book.rating != null || (book.defaultEdition.minutes ?? 0) > 0) && (
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] mt-0.5 flex-wrap">
          {personalRating != null && (
            <span
              className="inline-flex items-center gap-0.5 text-amber-400 font-semibold"
              aria-label={`Your rating: ${personalRating} out of 5 stars`}
              title={`Your rating: ${personalRating}/5`}
            >
              <Star
                className="w-3 h-3 fill-amber-400 text-amber-400"
                aria-hidden="true"
              />
              <span>{personalRating}/5</span>
            </span>
          )}
          {personalRating != null && (book.rating != null || (book.defaultEdition.minutes ?? 0) > 0) && (
            <span aria-hidden="true">·</span>
          )}
          {book.rating != null && (
            <span className="inline-flex items-center gap-0.5">
              <Star
                className="w-3 h-3 fill-amber-400 text-amber-400"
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
