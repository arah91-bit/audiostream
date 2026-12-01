import { useState } from 'react';
import {
  CheckCircle2,
  Loader2,
  Play,
  Sparkles,
  X,
  AlertCircle,
} from 'lucide-react';
import type { CatalogBook, Edition, GrabJob } from '@audiostream/shared';
import { formatDuration } from '../api';

interface Props {
  book: CatalogBook;
  activeGrab: GrabJob | null;
  onClose: () => void;
  onPlayLibraryItem: (itemId: string) => void;
  onGrabEdition: (title: string, edition: Edition) => void;
}

export function BookDetailModal({
  book,
  activeGrab,
  onClose,
  onPlayLibraryItem,
  onGrabEdition,
}: Props) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const editions =
    book.editions.length > 0 ? book.editions : [book.defaultEdition];
  const selected = editions[selectedIdx] ?? book.defaultEdition;

  const isGrabbingThis =
    activeGrab !== null &&
    activeGrab.asins[0] === selected.primaryAsin &&
    activeGrab.status !== 'failed' &&
    activeGrab.status !== 'ready';

  const isFailedThis =
    activeGrab !== null &&
    activeGrab.asins[0] === selected.primaryAsin &&
    activeGrab.status === 'failed';

  const resolvedItemId = selected.libraryItemId ?? book.libraryItemId;

  function handlePlayClick() {
    if (resolvedItemId) {
      onPlayLibraryItem(resolvedItemId);
    } else {
      onGrabEdition(book.title, selected);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4">
      <div className="w-full max-w-lg max-h-[90dvh] overflow-y-auto rounded-t-3xl sm:rounded-3xl bg-[#111520] border border-white/10 shadow-2xl pb-[env(safe-area-inset-bottom)]">
        <div className="sticky top-0 z-10 flex justify-end p-4 bg-gradient-to-b from-[#111520] to-transparent">
          <button
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-zinc-800/90 hover:bg-zinc-700 flex items-center justify-center text-zinc-300 cursor-pointer"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-6 pb-8 -mt-4">
          <div className="flex gap-4 items-start">
            <img
              src={selected.coverUrl ?? book.coverUrl ?? '/icon.svg'}
              alt={book.title}
              className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl object-cover shadow-lg bg-zinc-800 shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap gap-1.5 mb-2">
                {resolvedItemId ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
                    <CheckCircle2 className="w-3 h-3" /> In Library
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 border border-amber-500/30 px-2.5 py-0.5 text-[11px] font-medium text-amber-300">
                    <Sparkles className="w-3 h-3" /> On Demand
                  </span>
                )}
                {selected.isGraphicAudio && (
                  <span className="rounded-full bg-purple-500/20 border border-purple-400/30 px-2.5 py-0.5 text-[11px] font-medium text-purple-200">
                    GraphicAudio{selected.partCount > 1 ? ` · ${selected.partCount} Parts` : ''}
                  </span>
                )}
              </div>

              <h2 className="text-xl font-bold text-white leading-snug">
                {book.title}
              </h2>
              <p className="text-sm text-zinc-300 mt-0.5">
                {book.authors.join(', ') || 'Unknown Author'}
              </p>
              {selected.narrators.length > 0 && (
                <p className="text-xs text-zinc-400 mt-1">
                  Narrated by {selected.narrators.join(', ')}
                </p>
              )}
              {selected.minutes && (
                <p className="text-xs text-zinc-500 mt-0.5">
                  {formatDuration(selected.minutes * 60)}
                </p>
              )}
            </div>
          </div>

          <div className="mt-6">
            {isGrabbingThis ? (
              <div className="rounded-2xl bg-zinc-900 border border-amber-500/30 p-4">
                <div className="flex items-center justify-between text-sm font-medium text-amber-200 mb-2">
                  <span className="flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                    {activeGrab.message ?? 'Preparing audiobook…'}
                  </span>
                  {activeGrab.status === 'downloading' && (
                    <span>{activeGrab.progress}%</span>
                  )}
                </div>
                <div className="h-2 w-full rounded-full bg-zinc-800 overflow-hidden">
                  <div
                    className="h-full bg-amber-500 transition-all duration-300"
                    style={{
                      width: `${
                        activeGrab.status === 'searching'
                          ? 12
                          : activeGrab.status === 'processing'
                            ? 95
                            : Math.max(15, activeGrab.progress)
                      }%`,
                    }}
                  />
                </div>
              </div>
            ) : (
              <button
                onClick={handlePlayClick}
                className="w-full flex items-center justify-center gap-2.5 rounded-2xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-bold py-3.5 text-base shadow-lg shadow-amber-500/20 transition cursor-pointer"
              >
                <Play className="w-5 h-5 fill-current" />
                {resolvedItemId ? 'Play Now' : 'Get & Play'}
              </button>
            )}

            {isFailedThis && (
              <div className="mt-3 rounded-xl bg-red-500/10 border border-red-500/30 p-3 flex items-start gap-2.5 text-xs text-red-200">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium">{activeGrab.message}</p>
                  {editions.length > 1 && (
                    <p className="text-red-300/80 mt-0.5">
                      Try selecting another edition below.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>

          {editions.length > 1 && (
            <div className="mt-6">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-2.5">
                Editions ({editions.length})
              </h3>
              <div className="space-y-2">
                {editions.map((ed, idx) => (
                  <button
                    key={ed.primaryAsin}
                    onClick={() => setSelectedIdx(idx)}
                    className={`w-full text-left rounded-xl p-3 border transition cursor-pointer ${
                      idx === selectedIdx
                        ? 'bg-amber-500/10 border-amber-500/50 text-white'
                        : 'bg-zinc-900/60 border-white/5 text-zinc-300 hover:border-white/15'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium truncate">
                        {ed.isGraphicAudio
                          ? 'GraphicAudio (Dramatized)'
                          : ed.isUnabridged
                            ? 'Unabridged'
                            : 'Abridged'}
                        {ed.partCount > 1 ? ` · ${ed.partCount} Parts` : ''}
                      </span>
                      {ed.minutes && (
                        <span className="text-xs text-zinc-400 shrink-0">
                          {formatDuration(ed.minutes * 60)}
                        </span>
                      )}
                    </div>
                    {ed.narrators.length > 0 && (
                      <p className="text-xs text-zinc-400 mt-0.5 truncate">
                        {ed.narrators.join(', ')}
                      </p>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {book.summary && (
            <div className="mt-6">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-2">
                About
              </h3>
              <p
                className="text-sm text-zinc-300 leading-relaxed line-clamp-6"
                dangerouslySetInnerHTML={{ __html: book.summary }}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
