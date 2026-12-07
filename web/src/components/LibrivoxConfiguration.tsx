import { useState } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

export function LibrivoxConfiguration({ configuration, onSaved }: Props) {
  const enabled = configuration.settings.librivoxEnabled === 'true';
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function toggle() {
    setSaving(true);
    setError('');
    try {
      onSaved(await api.updateOwnerConfiguration({ librivoxEnabled: String(!enabled) }));
    } catch (error) {
      setError(error instanceof Error ? error.message : 'AudioStream could not save LibriVox settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="librivox-configuration" className="space-y-3">
      <h2 id="librivox-configuration" className="listening-title text-2xl">LibriVox</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Find public-domain audiobook recordings and their narrators in search. Playing a recording requires a configured Audiobookshelf import directory.
      </p>
      <label className="flex items-start gap-2 text-sm font-semibold">
        <input
          type="checkbox"
          checked={enabled}
          onChange={() => void toggle()}
          disabled={saving}
          className="mt-0.5"
        />
        <span>Enable LibriVox search</span>
      </label>
      {error && <p role="alert" className="break-words text-sm">{error}</p>}
    </section>
  );
}
