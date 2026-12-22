import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import type { ResumePoint } from '@audiostream/shared';
import { EbookReader } from './EbookReader';
import { readOfflineMutations, type ReadingChange } from '../offline/offlineStore';
import { queueReading, readerResume, uploadReading } from '../offline/readingSync';

export function SyncedReader({ localAudio, pending, ...props }: ComponentProps<typeof EbookReader> & {
  localAudio?: ResumePoint;
  pending: (count: number) => void;
}) {
  const { listenerId, item, downloadId } = props;
  const [resume, setResume] = useState<Awaited<ReturnType<typeof readerResume>>>();
  const latest = useRef<ReadingChange | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const changedAt = useRef(0);
  const initialAudio = useRef(localAudio);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = window.setTimeout(() => controller.abort(), 2000);
    void readerResume(listenerId, item, initialAudio.current, controller.signal, downloadId).then((result) => {
      clearTimeout(timeout);
      if (!active) return;
      changedAt.current = result.audio?.changedAt ?? result.reading?.changedAt ?? 0;
      setResume(result);
    });
    return () => { active = false; clearTimeout(timeout); controller.abort(); };
  }, [listenerId, item, downloadId]);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const change = latest.current;
    latest.current = undefined;
    if (change && navigator.onLine) {
      void uploadReading(listenerId, change).then(() => pending(readOfflineMutations(listenerId).length));
    }
  }, [listenerId, pending]);

  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [flush]);

  const moved = useCallback((point: ResumePoint) => {
    if (!item.asset) return;
    changedAt.current = Math.max(Date.now(), changedAt.current + 1);
    latest.current = queueReading(listenerId, item, { ...point, changedAt: changedAt.current });
    pending(readOfflineMutations(listenerId).length);
    // Keep every local movement, but bound uploads during scrolling and speed reading.
    timer.current ??= window.setTimeout(flush, 3000);
  }, [listenerId, item, pending, flush]);

  if (!resume) return <p role="status">Finding your passage…</p>;
  return <EbookReader {...props} initialWord={resume.reading?.offset} initialPageWord={resume.reading?.pageWord?.index}
    alignment={resume.alignment} initialAudio={resume.audio} onMove={moved} />;
}
