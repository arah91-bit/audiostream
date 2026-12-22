import { Cover } from './Cover';
import { ArrowDown, ArrowUp, GripVertical, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { getEditionLibraryItemId, type PlayQueueItem } from '@audiostream/shared';
import { SwipeToRemove } from './SwipeToRemove';

interface PlayQueueListProps {
  queue: PlayQueueItem[];
  onSelectQueueItem?: (item: PlayQueueItem) => void;
  onReorderQueue?: (nextQueue: PlayQueueItem[]) => void;
  onRemoveFromQueue?: (bookId: string) => void;
  itemSurfaceClassName?: string;
}

function findScrollContainer(list: HTMLElement) {
  for (let parent = list.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return document.scrollingElement;
}

export function PlayQueueList({
  queue,
  onSelectQueueItem,
  onReorderQueue,
  onRemoveFromQueue,
  itemSurfaceClassName = 'rounded-xl bg-[var(--bg-surface)]/80 border border-[var(--border-subtle)] p-2.5 flex items-center gap-2.5',
}: PlayQueueListProps) {
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: string; pointerId: number; startY: number; y: number; rowTop: number } | null>(null);
  const frame = useRef(0);
  const [announcement, setAnnouncement] = useState('');
  const [preview, setPreview] = useState<{ id: string; index: number; offset: number } | null>(null);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function moveItem(from: number, to: number) {
    if (from < 0 || to < 0 || to >= queue.length || from === to) return;
    const next = [...queue];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    if (onReorderQueue) {
      onReorderQueue(next);
      setAnnouncement(`${moved.book.title} moved to position ${to + 1} of ${queue.length}.`);
    }
  }

  function getDropPosition(id: string, y: number) {
    let index = 0;
    let rowTop = 0;
    for (const row of list.current?.children ?? []) {
      const bounds = row.getBoundingClientRect();
      if ((row as HTMLElement).dataset.queueId === id) {
        rowTop = bounds.top;
      } else if (y >= bounds.top + bounds.height / 2) {
        index += 1;
      }
    }
    return { index, rowTop };
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>, id: string) {
    event.stopPropagation();
    if (!event.isPrimary || event.button !== 0 || !list.current || drag.current) return;
    const { clientY, pointerId } = event;
    const { rowTop } = getDropPosition(id, clientY);
    drag.current = { id, pointerId, startY: clientY, y: clientY, rowTop };
    event.currentTarget.setPointerCapture(pointerId);
    const scrollContainer = findScrollContainer(list.current);
    const update = () => {
      const current = drag.current;
      if (!current) return;
      const { y, startY } = current;
      if (Math.abs(y - startY) >= 5) {
        if (scrollContainer) {
          const bounds = scrollContainer === document.scrollingElement
            ? { top: 0, bottom: window.innerHeight }
            : scrollContainer.getBoundingClientRect();
          const edge = 36;
          if (y < bounds.top + edge) scrollContainer.scrollTop -= 12;
          if (y > bounds.bottom - edge) scrollContainer.scrollTop += 12;
        }
        const position = getDropPosition(id, y);
        const offset = y - startY + current.rowTop - position.rowTop;
        setPreview((previous) =>
          previous?.id === id && previous.index === position.index && previous.offset === offset
            ? previous
            : { id, index: position.index, offset }
        );
      } else {
        setPreview(null);
      }
      frame.current = requestAnimationFrame(update);
    };
    frame.current = requestAnimationFrame(update);
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>, drop: boolean) {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    drag.current = null;
    cancelAnimationFrame(frame.current);
    setPreview(null);
    if (drop && Math.abs(event.clientY - current.startY) >= 5) {
      const from = queue.findIndex((item) => item.book.id === current.id);
      moveItem(from, getDropPosition(current.id, event.clientY).index);
    }
  }

  const [editing, setEditing] = useState(false);
  const draggedIndex = preview ? queue.findIndex((item) => item.book.id === preview.id) : -1;

  return (
    <>
    {queue.length > 0 && <div className="flex gap-2 items-center justify-between text-sm">
      <span className="min-w-0 truncate font-semibold">Next · {queue[0].book.title}</span>
      <button type="button" aria-pressed={editing} onClick={() => setEditing(!editing)}
        className="shrink-0 min-h-11 px-2 font-semibold text-[var(--accent)]">{editing ? 'Done' : 'Edit queue'}</button>
    </div>}
    <p className="sr-only"  role="status" aria-atomic="true">{announcement}</p>
    <div ref={list} className="space-y-2">
      {queue.map((item, idx) => {
        const owned = Boolean(getEditionLibraryItemId(item.book, item.edition));
        const dragging = preview?.id === item.book.id;
        const dropTarget = preview?.index === idx && draggedIndex !== idx;

        return (
          <div key={item.book.id} data-queue-id={item.book.id} className={dragging ? 'relative z-10' : 'relative'}>
            {dropTarget && (
              <div
                aria-hidden="true"
                className={`absolute inset-x-2 h-0.5 rounded-full bg-[var(--accent)] ${idx < draggedIndex ? '-top-[5px]' : '-bottom-[5px]'}`}
              />
            )}
            <div style={dragging ? { transform: `translateY(${preview.offset}px)` } : undefined}>
              <SwipeToRemove
                className={itemSurfaceClassName + ' flex-wrap'}
                onRemove={onRemoveFromQueue && (() => onRemoveFromQueue(item.book.id))}
              >
                {editing && onReorderQueue && queue.length > 1 && (
                  <button
                    type="button"
                    aria-label={`Drag to reorder ${item.book.title}`}
                    className="shrink-0 touch-none size-12 grid place-items-center rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-grab active:cursor-grabbing"
                    onPointerDown={(event) => startDrag(event, item.book.id)}
                    onPointerMove={(event) => {
                      const current = drag.current;
                      if (current && current.pointerId === event.pointerId) current.y = event.clientY;
                    }}
                    onPointerUp={(event) => finishDrag(event, true)}
                    onPointerCancel={(event) => finishDrag(event, false)}
                    onLostPointerCapture={(event) => finishDrag(event, false)}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                      event.preventDefault();
                      moveItem(idx, idx + (event.key === 'ArrowUp' ? -1 : 1));
                    }}
                  >
                    <GripVertical className="size-4" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onSelectQueueItem?.(item)}
                  className="flex items-center gap-2.5 flex-auto basis-40 min-w-0 text-left cursor-pointer"
                >
                  <Cover
                    src={
                      item.edition.coverUrl ?? item.book.coverUrl
                    }
                    className="w-11 h-11 rounded-lg object-cover bg-[var(--bg-surface-elevated)] shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-[var(--text-primary)] line-clamp-2 [overflow-wrap:anywhere]">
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
                      {owned ? 'In Library' : 'On Demand'} · {item.source === 'series' ? 'From series' : 'Added manually'}
                    </p>
                  </div>
                </button>

                {editing && <div className="ml-auto flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => moveItem(idx, idx - 1)}
                    disabled={idx === 0}
                    aria-label={`Move ${item.book.title} up`}
                    className="size-12 grid place-items-center rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowUp className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveItem(idx, idx + 1)}
                    disabled={idx === queue.length - 1}
                    aria-label={`Move ${item.book.title} down`}
                    className="size-12 grid place-items-center rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                  >
                    <ArrowDown className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveFromQueue?.(item.book.id)}
                    aria-label={`Remove ${item.book.title} from queue`}
                    className="size-12 grid place-items-center rounded-lg text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>}
              </SwipeToRemove>
            </div>
          </div>
        );
      })}
    </div>
    </>
  );
}
