import { useState, type FormEvent } from 'react';
import { Moon } from 'lucide-react';
import type { SleepTimerPreferences } from '@audiostream/shared';
import { needsSleepMotionPermission, requestSleepMotionPermission } from '../sleepMotion';

interface Props {
  settings: SleepTimerPreferences;
  onSave: (settings: SleepTimerPreferences) => void;
}

const REWIND_SECONDS = [15, 30, 45, 60, 90, 120];
const FIELD_STYLE =
  'block mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2.5 py-2 text-sm text-[var(--text-primary)]';

export function SleepTimerSettings({ settings, onSave }: Props) {
  const [scheduled, setScheduled] = useState(settings.bedtime !== null);
  const [shakeEnabled, setShakeEnabled] = useState(settings.shakeToReset);
  const [motionPermission, setMotionPermission] = useState<'granted' | 'denied' | null>(null);
  const [error, setError] = useState('');

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const presetsMinutes = String(fields.get('presets')).split(',').map((value) => Number(value.trim()));
    if (
      presetsMinutes.length > 6 ||
      new Set(presetsMinutes).size !== presetsMinutes.length ||
      presetsMinutes.some((value) => !Number.isInteger(value) || value < 1 || value > 180)
    ) {
      setError('Enter one to six different durations from 1 to 180 minutes, separated by commas.');
      return;
    }

    const bedtime = scheduled ? {
      start: String(fields.get('start')),
      end: String(fields.get('end')),
      durationMinutes: Number(fields.get('duration')),
    } : null;
    if (bedtime && bedtime.start === bedtime.end) {
      setError('Choose different start and end times for bedtime.');
      return;
    }

    setError('');
    onSave({
      presetsMinutes,
      rewindSeconds: Number(fields.get('rewind')),
      shakeToReset: shakeEnabled,
      bedtime,
    });
  }

  async function allowMotion() {
    setMotionPermission(await requestSleepMotionPermission() ? 'granted' : 'denied');
  }

  return (
    <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-4">
      <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
        <Moon className="w-4 h-4 text-[var(--accent)]" />
        Sleep Timer
      </h2>
      <form onSubmit={save} className="space-y-4 text-sm text-[var(--text-primary)]">
        <label className="block">
          Quick durations (minutes)
          <input
            name="presets"
            required
            defaultValue={settings.presetsMinutes.join(', ')}
            className={FIELD_STYLE}
          />
        </label>
        <label className="block">
          Rewind when the timer ends
          <select name="rewind" defaultValue={settings.rewindSeconds} className={FIELD_STYLE}>
            <option value={0}>Off</option>
            {REWIND_SECONDS.map((seconds) => (
              <option key={seconds} value={seconds}>{seconds} seconds</option>
            ))}
            {settings.rewindSeconds > 0 && !REWIND_SECONDS.includes(settings.rewindSeconds) && (
              <option value={settings.rewindSeconds}>{settings.rewindSeconds} seconds</option>
            )}
          </select>
        </label>
        <label className="flex items-center justify-between gap-3">
          Shake to reset an active timer
          <input
            type="checkbox"
            checked={shakeEnabled}
            onChange={(event) => {
              setShakeEnabled(event.currentTarget.checked);
              if (event.currentTarget.checked && needsSleepMotionPermission()) void allowMotion();
            }}
            className="size-5 accent-[var(--accent)]"
          />
        </label>
        {shakeEnabled && needsSleepMotionPermission() && motionPermission !== 'granted' && (
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => void allowMotion()}
              className="text-[var(--accent)] underline cursor-pointer"
            >
              Allow motion access on this device
            </button>
            {motionPermission === 'denied' && <p role="status">Motion access is unavailable on this device.</p>}
          </div>
        )}
        <label className="flex items-center justify-between gap-3">
          Automatic bedtime timer
          <input
            type="checkbox"
            checked={scheduled}
            onChange={(event) => setScheduled(event.currentTarget.checked)}
            className="size-5 accent-[var(--accent)]"
          />
        </label>
        <fieldset disabled={!scheduled} hidden={!scheduled} className="space-y-3">
          <p className="text-xs text-[var(--text-secondary)]">
            Start the timer when playback begins within this window in your device’s local time.
          </p>
          <div className="grid grid-cols-2 gap-3">
            <label>
              Starts at
              <input name="start" type="time" required defaultValue={settings.bedtime?.start ?? '22:00'} className={FIELD_STYLE} />
            </label>
            <label>
              Ends at
              <input name="end" type="time" required defaultValue={settings.bedtime?.end ?? '06:00'} className={FIELD_STYLE} />
            </label>
          </div>
          <label className="block">
            Timer duration (minutes)
            <input
              name="duration"
              type="number"
              min={1}
              max={180}
              required
              defaultValue={settings.bedtime?.durationMinutes ?? 30}
              className={FIELD_STYLE}
            />
          </label>
        </fieldset>
        {error && <p role="alert" className="text-red-400">{error}</p>}
        <button
          type="submit"
          className="rounded-xl bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-[var(--accent-contrast)] cursor-pointer"
        >
          Save sleep timer settings
        </button>
      </form>
    </section>
  );
}
