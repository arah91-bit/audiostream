import { useState, type FormEvent } from 'react';
import { RotateCcw } from 'lucide-react';
import type { AutoRewindPreferences } from '@audiostream/shared';

interface Props {
  settings: AutoRewindPreferences;
  onSave: (settings: AutoRewindPreferences) => void;
}

const FIELD_STYLE =
  'block mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-2 text-sm text-[var(--text-primary)]';

export function AutoRewindSettings({ settings, onSave }: Props) {
  const [enabled, setEnabled] = useState(settings.enabled);
  const [minRewindSeconds, setMinRewindSeconds] = useState(String(settings.minRewindSeconds));
  const [maxRewindSeconds, setMaxRewindSeconds] = useState(String(settings.maxRewindSeconds));
  const [activationDelaySeconds, setActivationDelaySeconds] = useState(
    String(settings.activationDelaySeconds)
  );
  const [chapterBarrier, setChapterBarrier] = useState(settings.chapterBarrier);
  const [error, setError] = useState('');

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const min = Number(minRewindSeconds);
    const max = Number(maxRewindSeconds);
    const delay = Number(activationDelaySeconds);

    if (
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      !Number.isFinite(delay) ||
      min < 0 ||
      min > 300 ||
      max < 0 ||
      max > 300 ||
      delay < 0 ||
      delay > 300
    ) {
      setError('Enter rewind and delay durations between 0 and 300 seconds.');
      return;
    }

    if (max < min) {
      setError('Maximum rewind must be at least the minimum rewind.');
      return;
    }

    setError('');
    onSave({
      enabled,
      minRewindSeconds: min,
      maxRewindSeconds: max,
      activationDelaySeconds: delay,
      chapterBarrier,
    });
  }

  return (
    <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <RotateCcw className="w-4 h-4 text-[var(--accent)]" />
          Smart Auto-Rewind
        </h2>
        <p className="text-xs text-[var(--text-secondary)]">
          Automatically rewind slightly when resuming after a pause.
        </p>
      </div>

      <form onSubmit={save} className="space-y-4 text-sm text-[var(--text-primary)]">
        <label className="flex items-center justify-between gap-3 cursor-pointer">
          <span>Auto-rewind on resume</span>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.currentTarget.checked)}
            className="size-5 shrink-0 accent-[var(--accent)]"
          />
        </label>

        <fieldset disabled={!enabled} className="space-y-3 disabled:opacity-50">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="block">
              Minimum rewind (seconds)
              <input
                name="minRewindSeconds"
                type="number"
                min={0}
                max={300}
                step="any"
                required
                value={minRewindSeconds}
                onChange={(event) => setMinRewindSeconds(event.currentTarget.value)}
                className={FIELD_STYLE}
              />
            </label>
            <label className="block">
              Maximum rewind (seconds)
              <input
                name="maxRewindSeconds"
                type="number"
                min={0}
                max={300}
                step="any"
                required
                value={maxRewindSeconds}
                onChange={(event) => setMaxRewindSeconds(event.currentTarget.value)}
                className={FIELD_STYLE}
              />
            </label>
            <label className="block">
              Activation delay (seconds)
              <input
                name="activationDelaySeconds"
                type="number"
                min={0}
                max={300}
                step="any"
                required
                value={activationDelaySeconds}
                onChange={(event) => setActivationDelaySeconds(event.currentTarget.value)}
                className={FIELD_STYLE}
              />
            </label>
          </div>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span>
              <span className="block text-sm font-medium text-[var(--text-primary)]">
                Stay within current chapter
              </span>
              <span className="block text-xs text-[var(--text-secondary)]">
                Never rewind past the start of the active chapter.
              </span>
            </span>
            <input
              type="checkbox"
              checked={chapterBarrier}
              onChange={(event) => setChapterBarrier(event.currentTarget.checked)}
              className="size-5 shrink-0 accent-[var(--accent)]"
            />
          </label>
        </fieldset>

        {error && <p role="alert" className="text-red-400">{error}</p>}

        <button
          type="submit"
          className="rounded-xl bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-[var(--accent-contrast)] cursor-pointer"
        >
          Save auto-rewind settings
        </button>
      </form>
    </section>
  );
}
