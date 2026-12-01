import type { ReactNode } from 'react';
import { ArrowLeft, BookOpen, Loader2, User } from 'lucide-react';
import type { CatalogBook } from '@audiostream/shared';

interface Props {
  type: 'author' | 'series';
  name: string;
  items: CatalogBook[];
  loading: boolean;
  error: string | null;
  onBack: () => void;
  renderCard: (book: CatalogBook) => ReactNode;
}

export function CatalogCollectionView({
  type,
  name,
  items,
  loading,
  error,
  onBack,
  renderCard,
}: Props) {
  return (
    <div className="space-y-5">
      <header className="space-y-3">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back
        </button>

        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
            {type === 'author' ? (
              <User className="w-5 h-5 text-[var(--accent)]" />
            ) : (
              <BookOpen className="w-5 h-5 text-[var(--accent)]" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--accent)]">
              {type === 'author' ? 'Author Catalog' : 'Series Order'}
            </p>
            <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)] break-words">
              {name}
            </h1>
            {!loading && !error && (
              <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                {items.length} {items.length === 1 ? 'book' : 'books'} in full
                catalog
              </p>
            )}
          </div>
        </div>
      </header>

      {loading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)]" />
        </div>
      ) : error ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-red-500/30 p-6 text-center text-sm text-red-400">
          {error}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-8 text-center text-sm text-[var(--text-secondary)]">
          No catalog books found for {name}.
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
          {items.map((book) => (
            <div key={book.id}>{renderCard(book)}</div>
          ))}
        </div>
      )}
    </div>
  );
}
