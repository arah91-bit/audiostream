import { AlertCircle, CheckCircle2, Clock, Loader2 } from 'lucide-react';
import type { GrabJob } from '@audiostream/shared';

export function isGrabInProgress(grab: GrabJob): boolean {
  return (
    grab.status === 'queued' ||
    grab.status === 'searching' ||
    grab.status === 'downloading' ||
    grab.status === 'processing'
  );
}

export function grabProgressPercent(grab: GrabJob): number {
  if (grab.status === 'queued') return 6;
  if (grab.status === 'searching') return 12;
  if (grab.status === 'processing') return 95;
  if (grab.status === 'ready') return 100;
  return Math.max(15, grab.progress);
}

export function GrabStatusPill({ grab }: { grab: GrabJob }) {
  if (grab.status === 'ready') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text-primary)]">
        <CheckCircle2 className="w-3 h-3" />
        Ready
      </span>
    );
  }
  if (grab.queuedForDownload) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)]">
        <Clock className="h-3 w-3" />
        Queued for download
      </span>
    );
  }
  if (grab.status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-red-500/15 border border-red-500/30 px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text-primary)]">
        <AlertCircle className="w-3 h-3" />
        Failed
      </span>
    );
  }
  if (grab.status === 'queued') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)]">
        <Clock className="w-3 h-3" />
        Queued
      </span>
    );
  }

  const label =
    grab.status === 'processing'
      ? 'Importing…'
      : grab.status === 'downloading'
        ? grab.progress > 0
          ? `Downloading ${grab.progress}%`
          : 'Downloading…'
        : 'Searching…';

  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-soft)] border border-[var(--accent)]/30 px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
      <Loader2 className="w-3 h-3 animate-spin" />
      {label}
    </span>
  );
}

export function GrabProgressBar({ grab }: { grab: GrabJob }) {
  return (
    <div className="h-1.5 w-full rounded-full bg-[var(--bg-surface-elevated)] overflow-hidden">
      <div
        className="h-full bg-[var(--accent)] transition-all duration-300"
        style={{ width: `${grabProgressPercent(grab)}%` }}
      />
    </div>
  );
}
