import { AudioLines, Loader2, Play } from 'lucide-react';
import { parseSeriesLabel, type LibraryItem } from '@audiostream/shared';
import { chapterAt } from './PlaybackTimeline';
import type { PlaybackSession } from '@audiostream/shared';
import { bookSpeedKey, listenedPercent, readBookSpeed, remainingTime } from '../playbackDisplay';
import type { ActivePlaybackState } from './AudioPlayer';
import { Cover } from './Cover';

interface Props {
  item: LibraryItem;
  featured?: boolean;
  listenerId: string;
  defaultSpeed: number;
  playback?: ActivePlaybackState;
  resuming: string | null;
  needsConnection: boolean;
  chapters?: PlaybackSession['chapters'];
  status?: string;
  onDetails: () => void;
  onSelectAuthor: (author: string) => void;
  onSelectSeries: (series: string) => void;
  onResume: () => void;
}

export function ListeningCard({
  item, featured, listenerId, defaultSpeed, playback, resuming, needsConnection, chapters, status,
  onDetails, onSelectAuthor, onSelectSeries, onResume,
}: Props) {
  const position = playback?.globalTime ?? item.progress?.currentTime ?? 0;
  const speed = playback?.speed ?? readBookSpeed(bookSpeedKey(listenerId, item.id)) ?? defaultSpeed;
  const percent = listenedPercent(position, item.duration);
  const timeLeft = remainingTime(position, item.duration, speed);
  const chapter = chapters?.length ? 'Chapter ' + (chapterAt(chapters, position) + 1) + ' of ' + chapters.length : '';
  const series = item.seriesName?.trim() ? parseSeriesLabel(item.seriesName.split(',')[0]) : null;
  const label = playback?.playing ? 'Now Playing' : 'Resume';

  const details = (
    <div className="listening-info">
      <button type="button" onClick={onDetails} className="book-title text-left">
        <span className={featured ? 'listening-title line-clamp-3' : 'line-clamp-2'}>{item.title}</span>
      </button>
      {item.authorName && item.authorName !== 'Unknown Author' && (
        <div className="book-authors">
          {item.authorName.split(',').map(name => name.trim()).filter(Boolean).map((name, index) => (
            <button key={index} type="button" onClick={() => onSelectAuthor(name)}>{name}</button>
          ))}
        </div>
      )}
      {series?.title && (
        <button type="button" className="book-series" onClick={() => onSelectSeries(series.title)}>
          {series.title}{series.seq ? ` #${series.seq}` : ''}
        </button>
      )}
    </div>
  );

  const resume = needsConnection ? null : (
    <button type="button" className="resume-play brand-action" onClick={onResume}
      disabled={resuming !== null}
      aria-label={`${playback?.playing ? 'Open Now Playing for' : 'Resume'} ${item.title}`}>
      {resuming === item.id ? <Loader2 className="size-5 animate-spin" /> :
        playback?.playing ? <AudioLines className="size-5" /> : <Play className="size-4 fill-current" />}
      {featured && label}
    </button>
  );
  const progress = (
    <div className="listening-progress" role="progressbar" aria-label="Book progress" aria-valuenow={percent}>
      <div style={{ width: `${percent}%` }} />
    </div>
  );

  if (featured) {
    return (
      <section aria-labelledby="continue-listening" className="resume-card">
        <h2 id="continue-listening"><AudioLines aria-hidden="true" size={19} /> Continue Listening</h2>
        <button type="button" onClick={onDetails} aria-label={`Details for ${item.title}`} className="resume-cover">
          <Cover src={item.coverUrl} />
        </button>
        {details}
        <div className="resume-controls">
          <div className="resume-position">
            {chapter && <small className="block mb-1 text-xs">{chapter}</small>}
            {progress}
            <p>{percent}% listened {item.duration > 0 && <span>{timeLeft} at {speed}×</span>}</p>
            {status && !needsConnection && <p>{status}</p>}
          </div>
          {resume ?? <span className="text-xs font-semibold">Needs connection</span>}
        </div>
      </section>
    );
  }

  return (
    <div className="shelf-book w-36 sm:w-40 shrink-0">
      <div className="relative">
        <button type="button" onClick={onDetails} aria-label={`Details for ${item.title}`} className="shelf-cover">
          <Cover src={item.coverUrl} loading="lazy" />
        </button>
        {resume}
      </div>
      {progress}
      {details}
      {status && !needsConnection && <p className="book-time">{status}</p>}
      <p className="book-time">{needsConnection ? 'Needs connection' : item.duration > 0 && timeLeft}</p>
    </div>
  );
}
