import { useState, type FormEvent } from 'react';
import { Pencil, Play, Square, Trash2 } from 'lucide-react';
import type { AudioBookmark, Chapter } from '@audiostream/shared';
import { formatTimestamp } from '../api';

interface Props {
  bookmark: AudioBookmark;
  chapter: Chapter | undefined;
  previewing: boolean;
  onPreview: () => void;
  onJump: () => void;
  onRename: (title: string) => Promise<boolean>;
  onDelete: () => void;
}

export function AudioBookmarkRow({ bookmark, chapter, previewing, onPreview, onJump, onRename, onDelete }: Props) {
  const [title, setTitle] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !title?.trim()) return;
    setSaving(true);
    if (await onRename(title.trim())) setTitle(null);
    setSaving(false);
  }

  return (
    <div className="rounded-xl bg-[var(--bg-surface)]/80 border border-[var(--border-subtle)]">
      {title !== null ? (
        <form onSubmit={submitRename} className="flex flex-wrap items-center gap-2 p-3">
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            aria-label="Rename bookmark"
            autoFocus
            disabled={saving}
            className="min-w-0 flex-1 rounded-lg bg-[var(--bg-app)] border border-[var(--border-subtle)] px-3 py-2 text-sm"
          />
          <button type="submit" disabled={saving || !title.trim()} aria-label="Save bookmark title" className="grid place-items-center min-h-11 min-w-11 p-2 text-xs font-semibold disabled:opacity-50 cursor-pointer">
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" disabled={saving} onClick={() => setTitle(null)} className="grid place-items-center min-h-11 min-w-11 p-2 text-xs text-[var(--text-secondary)] cursor-pointer">
            Cancel
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-1 pr-2">
          <button type="button" onClick={onJump} className="flex-1 min-w-24 px-3 py-3 text-left cursor-pointer">
            <span className="block truncate text-sm font-medium text-[var(--text-primary)]">{bookmark.title}</span>
            <span className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              {chapter && <span className="truncate">{chapter.title}</span>}
              <span className="shrink-0">{formatTimestamp(bookmark.time - (chapter?.start ?? 0))}</span>
            </span>
          </button>
          <button
            type="button"
            onClick={onPreview}
            aria-label={`${previewing ? 'Stop preview' : 'Preview bookmark'} ${bookmark.title}`}
            title={previewing ? 'Stop preview' : 'Preview 8 seconds'}
            className="grid place-items-center min-h-11 min-w-11 p-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
          >
            {previewing ? <Square aria-hidden="true" className="w-4 h-4" /> : <Play aria-hidden="true" className="w-4 h-4" />}
          </button>
          <button type="button" onClick={() => setTitle(bookmark.title)} aria-label={`Rename bookmark ${bookmark.title}`} className="grid place-items-center min-h-11 min-w-11 p-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer shrink-0">
            <Pencil aria-hidden="true" className="w-4 h-4" />
          </button>
          <button type="button" onClick={onDelete} aria-label={`Delete bookmark ${bookmark.title}`} className="grid place-items-center min-h-11 min-w-11 p-2 text-[var(--text-secondary)] hover:text-red-400 cursor-pointer shrink-0">
            <Trash2 aria-hidden="true" className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
}
