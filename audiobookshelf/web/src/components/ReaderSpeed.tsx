import { useEffect, useEffectEvent } from 'react';

export default function ReaderSpeed({ words, word, running, wpm, onRunningChange, onMove, onPace, onExit }: {
  words: string[];
  word: number;
  running: boolean;
  wpm: number;
  onRunningChange: (running: boolean) => void;
  onMove: (delta: number) => void;
  onPace: (wpm: number) => void;
  onExit: () => void;
}) {
  const chunk = words.slice(word, word + 3);
  const last = word + chunk.length >= words.length;
  const advance = useEffectEvent(() => {
    if (last) onRunningChange(false);
    else onMove(chunk.length);
  });

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(advance, 180_000 / wpm);
    function pause(event: KeyboardEvent) {
      if (event.key === 'Escape') onRunningChange(false);
    }
    function onVisibility() {
      if (document.hidden) onRunningChange(false);
    }
    window.addEventListener('keydown', pause);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('keydown', pause);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [running, wpm, onRunningChange]);

  return (
    <div className="reader-speed" role="region" aria-label="Speed Read">
      <p data-word-position={word}>
        {chunk.map((text, index) => <span key={index} data-focus={index === Math.floor(chunk.length / 2)}>{text}</span>)}
      </p>
      {running ? (
        <button autoFocus type="button" className="reader-speed-pause" aria-label="Pause Speed Read" onClick={() => onRunningChange(false)} />
      ) : (
        <div className="reader-speed-controls">
          <button type="button" className="reader-control" onClick={onExit}>Back to reading</button>
          <button type="button" className="reader-control" disabled={word === 0} onClick={() => onMove(-3)}>Previous words</button>
          <button type="button" className="reader-control" disabled={last} onClick={() => onRunningChange(true)}>Start Speed Read</button>
          <button type="button" className="reader-control" disabled={last} onClick={() => onMove(3)}>Next words</button>
          <label className="reader-setting">Words per minute
            <select value={wpm} onChange={(event) => onPace(Number(event.target.value))}>
              {[180, 240, 280, 320, 360, 420, 500, 600, 750, 900].map((pace) => <option key={pace}>{pace}</option>)}
            </select>
          </label>
        </div>
      )}
    </div>
  );
}
