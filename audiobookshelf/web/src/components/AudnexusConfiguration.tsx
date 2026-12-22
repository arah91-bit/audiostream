import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

export function AudnexusConfiguration({ configuration, onSaved }: Props) {
  const [enabledDraft, setEnabled] = useState<boolean>();
  const [urlDraft, setUrl] = useState<string>();
  const enabled = enabledDraft ?? configuration.settings.audnexusEnabled === 'true';
  const url = urlDraft ?? configuration.settings.audnexusUrl ?? '';
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const saved = await api.updateOwnerConfiguration({ audnexusEnabled: String(enabled), audnexusUrl: url });
      onSaved(saved);
      setEnabled(undefined);
      setUrl(undefined);
      setMessage('Audnexus settings saved.');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'AudioStream could not save Audnexus settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="audnexus-configuration" className="space-y-3">
      <h2 id="audnexus-configuration" className="listening-title text-2xl">Audnexus</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Find Audible recordings by title. Search requires Audnexus 1.15 or later and access to Audible.
      </p>
      <form onSubmit={(event) => void save(event)} className="space-y-3">
        <label className="flex items-start gap-2 text-sm font-semibold">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)}
            disabled={saving} className="mt-0.5" />
          <span>Enable Audnexus search</span>
        </label>
        <label className="block space-y-1 text-sm font-semibold">
          <span>Audnexus API URL</span>
          <input type="url" required value={url} onChange={(event) => setUrl(event.target.value)}
            disabled={saving} className="block min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 font-normal" />
        </label>
        <button type="submit" disabled={saving} className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60">
          {saving ? 'Saving…' : 'Save Audnexus settings'}
        </button>
        {message && <p role="status" className="text-sm">{message}</p>}
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
