import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import type { PlayQueueItem } from '@audiostream/shared';

interface PlayQueueListProps {
  queue: PlayQueueItem[];
  onPlayQueueItem?: (item: PlayQueueItem) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  itemSurfaceClassName?: string;
}

export function PlayQueueList({
  queue,
  onPlayQueueItem,
  onReorderQueue,
  onRemoveFromQueue,
  itemSurfaceClassName = 'rounded-xl bg-[var(--bg-surface)]/80 border border-[var(--border-subtle)] p-2.5 flex items-center gap-2.5',
}: PlayQueueListProps) {
  return (
    <div className="space-y-2">
      {queue.map((item, idx) => {
        const owned = Boolean(
          item.book.libraryItemId ??
            item.edition.libraryItemId ??
            item.book.inLibrary
        );
        const moveItem = (delta: -1 | 1) => {
          const targetIdx = idx + delta;
          if (targetIdx < 0 || targetIdx >= queue.length) return;
          const next = [...queue];
          const [moved] = next.splice(idx, 1);
          next.splice(targetIdx, 0, moved);
          onReorderQueue?.(next);
        };

        return (
          <div key={item.book.id} className={itemSurfaceClassName}>
            <button
              type="button"
              onClick={() => onPlayQueueItem?.(item)}
              className="flex items-center gap-2.5 flex-1 min-w-0 text-left cursor-pointer"
            >
              <img
                src={
                  item.edition.coverUrl ?? item.book.coverUrl ?? '/icon.svg'
                }
                alt={item.book.title}
                className="w-11 h-11 rounded-lg object-cover bg-[var(--bg-surface-elevated)] shrink-0"
              />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                  {item.book.title}
                </p>
                <p className="text-xs text-[var(--text-secondary)] truncate">
                  {item.book.authors[0] ?? 'Unknown Author'}
                  {item.book.series[0]
                    ? ` · ${item.book.series[0].title}${
                        item.book.series[0].seq
                          ? ` #${item.book.series[0].seq}`
                          : ''
                      }`
                    : ''}
                </p>
                <p className="text-[11px] text-[var(--text-muted)]">
                  {owned ? 'In Library' : 'On Demand'}
                </p>
              </div>
            </button>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => moveItem(-1)}
                disabled={idx === 0}
                aria-label={`Move ${item.book.title} up`}
                className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
              >
                <ArrowUp className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => moveItem(1)}
                disabled={idx === queue.length - 1}
                aria-label={`Move ${item.book.title} down`}
                className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
              >
                <ArrowDown className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onRemoveFromQueue?.(item.book.id)}
                aria-label={`Remove ${item.book.title} from queue`}
                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-red-400 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
