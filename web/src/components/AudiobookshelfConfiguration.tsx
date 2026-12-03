import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

const inputClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';

export function AudiobookshelfConfiguration({
  configuration,
  onSaved,
}: {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}) {
  const { absUrl = '', absLibraryId = '' } = configuration.settings;
  const hasKey = configuration.secretsConfigured.absApiKey;
  const connection = configuration.connections?.audiobookshelf;
  const [url, setUrl] = useState<string>();
  const [libraryId, setLibraryId] = useState<string>();
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const updated = await api.updateOwnerConfiguration({
        absUrl: url ?? absUrl,
        absLibraryId: libraryId ?? absLibraryId,
        ...(apiKey ? { absApiKey: apiKey } : {}),
      });
      onSaved(updated);
      setUrl(undefined);
      setLibraryId(undefined);
      setApiKey('');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'AudioStream could not save the Audiobookshelf settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="audiobookshelf-configuration" className="space-y-4">
      <h2 id="audiobookshelf-configuration" className="listening-title text-2xl">Audiobookshelf</h2>
      <p className="text-sm" role="status">
        {connection?.status === 'connected' && 'Audiobook library verified.'}
        {connection?.status === 'checking' && 'Checking the audiobook library…'}
        {connection?.status === 'unconfigured' && 'Enter the server URL, library ID, and API key to verify the connection.'}
        {connection?.status === 'unavailable' && connection.diagnostic.message}
      </p>
      <form onSubmit={save} className="space-y-3">
        <fieldset disabled={saving} className="space-y-3">
          <label className="block space-y-1 text-sm font-semibold">
            <span>Server URL</span>
            <input type="url" autoComplete="url" required maxLength={2048} className={inputClass}
              value={url ?? absUrl} onChange={(event) => setUrl(event.currentTarget.value)} />
          </label>
          <label className="block space-y-1 text-sm font-semibold">
            <span>Audiobook library ID</span>
            <input type="text" required maxLength={128} className={inputClass}
              value={libraryId ?? absLibraryId} onChange={(event) => setLibraryId(event.currentTarget.value)} />
          </label>
          <label className="block space-y-1 text-sm font-semibold">
            <span>API key {hasKey && '(configured)'}</span>
            <input type="password" autoComplete="new-password" required={!hasKey} maxLength={4096} className={inputClass}
              aria-describedby="abs-api-key-help" value={apiKey} onChange={(event) => setApiKey(event.currentTarget.value)} />
          </label>
          <p id="abs-api-key-help" className="text-sm text-[var(--text-secondary)]">
            Use an API key with read access to the selected library. Listeners sign in with their own Audiobookshelf accounts.
          </p>
          <button type="submit" disabled={(url ?? absUrl) === absUrl && (libraryId ?? absLibraryId) === absLibraryId && !apiKey}
            className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60">
            {saving ? 'Checking…' : 'Verify and save Audiobookshelf'}
          </button>
        </fieldset>
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
