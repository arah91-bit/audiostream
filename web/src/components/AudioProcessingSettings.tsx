import { useState, type FormEvent } from 'react';
import {
  isVoiceEqPreset,
  VOICE_EQ_PRESETS,
  type AudioProcessingPreferences,
  type VoiceEqPreset,
} from '@audiostream/shared';
import { bookAudioOverride } from '../audioProcessing';

interface Props {
  preferences: AudioProcessingPreferences;
  libraryItemId: string;
  onApply: (preferences: AudioProcessingPreferences) => void;
}

const PRESET_LABELS: Record<VoiceEqPreset, string> = {
  off: 'Off',
  'voice-clarity': 'Voice Clarity',
  'reduce-bass': 'Reduce Bass',
  'treble-boost': 'Treble Boost',
};

const SELECT_STYLE =
  'ml-3 min-w-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-2 py-1.5';
const ROW_STYLE = 'flex items-center justify-between gap-2';

export function AudioProcessingSettings({ preferences, libraryItemId, onApply }: Props) {
  const override = bookAudioOverride(preferences, libraryItemId);
  const [scope, setScope] = useState(override ? 'book' : 'global');
  const [draft, setDraft] = useState(override ?? preferences.defaults);

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onApply(scope === 'book'
      ? { ...preferences, overrides: { ...preferences.overrides, [libraryItemId]: draft } }
      : { ...preferences, defaults: draft });
  }

  function removeOverride() {
    const overrides = { ...preferences.overrides };
    delete overrides[libraryItemId];
    onApply({ ...preferences, overrides });
  }

  return (
    <form
      aria-label="Audio settings"
      onSubmit={apply}
      className="mx-4 mb-2 flex flex-col gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-sm"
    >
      <label className={ROW_STYLE}>
        Apply to
        <select
          className={SELECT_STYLE}
          value={scope}
          onChange={(event) => {
            const next = event.currentTarget.value;
            setScope(next);
            setDraft(next === 'book' ? override ?? preferences.defaults : preferences.defaults);
          }}
        >
          <option value="global">All books (default)</option>
          <option value="book">This book</option>
        </select>
      </label>
      <label className={ROW_STYLE}>
        Volume Boost
        <input
          type="checkbox"
          checked={draft.volumeBoost}
          className="size-5 accent-[var(--accent)]"
          onChange={(event) => setDraft({ ...draft, volumeBoost: event.currentTarget.checked })}
        />
      </label>
      <label className={ROW_STYLE}>
        Loudness Leveling
        <input
          type="checkbox"
          checked={draft.loudnessLeveling}
          className="size-5 accent-[var(--accent)]"
          onChange={(event) => setDraft({ ...draft, loudnessLeveling: event.currentTarget.checked })}
        />
      </label>
      <label className={ROW_STYLE}>
        Voice EQ
        <select
          className={SELECT_STYLE}
          value={draft.voiceEq}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (isVoiceEqPreset(value)) setDraft({ ...draft, voiceEq: value });
          }}
        >
          {VOICE_EQ_PRESETS.map((preset) => (
            <option key={preset} value={preset}>{PRESET_LABELS[preset]}</option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {scope === 'book' && override && (
          <button type="button" onClick={removeOverride} className="text-xs underline cursor-pointer">
            Use defaults for this book
          </button>
        )}
        <button
          type="submit"
          className="rounded-lg bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-[var(--accent-contrast)] cursor-pointer"
        >
          Apply audio settings
        </button>
      </div>
    </form>
  );
}
