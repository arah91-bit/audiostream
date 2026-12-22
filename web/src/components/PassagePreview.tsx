import { useEffect, useState } from 'react';
import { cueAtTime, passageSections, type EbookImport, type PlaybackSession } from '@audiostream/shared';
import { api } from '../api';
import { cachedAlignment, readEbook } from '../offline/ebookDownload';

// Preview text without opening a reader, moving the playhead or updating a resume point.
export function PassagePreview({ listener, item, session, time, local }: {
  listener: string; item: EbookImport; session: PlaybackSession; time: number; local: boolean;
}) {
  const [text, setText] = useState('Finding the bookmarked passage…');
  useEffect(() => {
    const abort = new AbortController();
    async function preview() {
      const { libraryItemId, audioRevision } = session;
      if (!audioRevision || !item.asset) return;
      const alignment = (local && await cachedAlignment(listener, item, libraryItemId, audioRevision).catch(() => undefined))
        || (await api.readingProgress(item.book.id, item.asset.revision, listener, undefined, abort.signal)).alignment;
      if (!alignment || alignment.audioRevision !== audioRevision || alignment.itemId !== libraryItemId ||
          alignment.revision !== item.asset.revision || alignment.duration !== session.duration) return;
      const cue = cueAtTime(alignment, time);
      if (!cue) return;
      const data = local ? await (await readEbook(listener, libraryItemId, item)).json()
        : await api.ebookChapters(item.book.id, abort.signal);
      const words = passageSections(data.chapters).flatMap(s => s.paragraphs.flatMap(p => p.words));
      if (words.length !== alignment.words) return;
      return words.slice(Math.max(0, cue.word - 18), cue.endWord + 25).join(' ');
    }
    void preview().catch(() => undefined).then(value => {
      if (!abort.signal.aborted) setText(value || 'No matching passage for this bookmark in the current files.');
    });
    return () => abort.abort();
  }, [listener, item.book.id, item.asset?.revision, session, time, local]);
  return <p role="status" className="listening-title text-xl leading-relaxed">{text}</p>;
}
