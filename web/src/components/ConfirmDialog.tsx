import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { PlayQueueItem } from '@audiostream/shared';

export function ConfirmDialog({ title, description, action, onCancel, onConfirm }: {
  title: string;
  description: string;
  action: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    dialog.querySelector('button')?.focus();
    return () => {
      dialog.close?.();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={ref} data-confirmation aria-labelledby={id} aria-describedby={id + '-description'}
      onCancel={e => { e.preventDefault(); e.stopPropagation(); onCancel(); }}
      onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) onCancel(); }}
      onKeyDown={e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); onCancel(); } }}
      className="m-auto w-[min(90vw,24rem)] rounded-3xl bg-[var(--bg-surface)] text-[var(--text-primary)] backdrop:bg-black/70">
      <div className="space-y-4 p-5">
        <h2 className="listening-title text-2xl" id={id}>{title}</h2>
        <p className="break-words text-sm text-[var(--text-secondary)]" id={id + '-description'}>{description}</p>
        <div className="flex flex-wrap gap-3">
          <button type="button" data-cancel className="player-sheet-button grow" onClick={onCancel}>Cancel</button>
          <button type="button" className="min-h-12 grow rounded-xl bg-[var(--danger-fill)] px-3 text-sm font-semibold text-white" onClick={onConfirm}>{action}</button>
        </div>
      </div>
    </dialog>
  );
}

export function ClearQueue({ queue, clear, restore }: {
  queue: PlayQueueItem[];
  clear?: () => void;
  restore?: (items: PlayQueueItem[]) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [previous, setPrevious] = useState<PlayQueueItem[]>();
  useEffect(() => {
    if (queue.length) setPrevious(undefined);
    else setConfirm(false);
  }, [queue]);
  if (!queue.length) return previous && restore ? (
    <button type="button" className="player-sheet-button" onClick={() => {
      restore(previous);
      setPrevious(undefined);
    }}>Undo clear</button>
  ) : null;
  if (!clear) return null;
  return <>
    <button type="button" aria-label="Clear queue" className="player-sheet-button" onClick={() => setConfirm(true)}>Clear</button>
    {confirm && <ConfirmDialog title="Clear the play queue?"
      description={`Remove ${queue.length} ${queue.length === 1 ? 'book' : 'books'} from Up Next? Current playback will continue.`}
      action="Clear all" onCancel={() => setConfirm(false)}
      onConfirm={() => { setConfirm(false); setPrevious(queue); clear(); }} />}
  </>;
}
