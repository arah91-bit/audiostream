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
  const [libraries, setLibraries] = useState<{ id: string; name: string }[]>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const serverUrl = url ?? absUrl;
  const needsKey = !hasKey || serverUrl !== absUrl;

  function clearLibraries() {
    setLibraryId(undefined);
    setLibraries(undefined);
    setError('');
  }

  async function loadLibraries() {
    setLoading(true);
    setError('');
    try {
      const result = await api.listOwnerAudiobookLibraries(serverUrl, apiKey);
      setLibraries(result.libraries);
      setLibraryId(result.libraries.some(({ id }) => id === absLibraryId) ? absLibraryId : '');
    } catch (error) {
      clearLibraries();
      setError(error instanceof Error ? error.message : 'AudioStream could not load libraries.');
    } finally {
      setLoading(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!libraryId) return;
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
      setLibraries(undefined);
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
        {connection?.status === 'unconfigured' && 'Enter the server URL and API key to find your audiobook libraries.'}
        {connection?.status === 'unavailable' && connection.diagnostic.message}
      </p>
      <form onSubmit={save} className="space-y-3">
        <fieldset disabled={saving || loading} className="space-y-3">
          <label className="block space-y-1 text-sm font-semibold">
            <span>Server URL</span>
            <input type="url" autoComplete="url" required maxLength={2048} className={inputClass}
              value={serverUrl} onChange={(event) => { setUrl(event.currentTarget.value); clearLibraries(); }} />
          </label>
          <label className="block space-y-1 text-sm font-semibold">
            <span>API key {hasKey && '(configured)'}</span>
            <input type="password" autoComplete="new-password" required={needsKey} maxLength={4096} className={inputClass}
              aria-describedby="abs-api-key-help" value={apiKey} onChange={(event) => { setApiKey(event.currentTarget.value); clearLibraries(); }} />
          </label>
          <p id="abs-api-key-help" className="text-sm text-[var(--text-secondary)]">
            Use an API key with read access to the selected library. Listeners sign in with their own Audiobookshelf accounts.
          </p>
          <button type="button" onClick={() => void loadLibraries()} disabled={!serverUrl.trim() || (needsKey && !apiKey.trim())}
            className="min-h-11 rounded-lg border border-[var(--border-subtle)] px-4 text-sm font-semibold disabled:opacity-60">
            {loading ? 'Finding libraries…' : 'Find libraries'}
          </button>
          {libraries?.length === 0 && <p role="status">This key cannot access any audiobook libraries.</p>}
          {Boolean(libraries?.length) && (
            <label className="block space-y-1 text-sm font-semibold">
              <span>Audiobook library</span>
              <select required className={inputClass} value={libraryId ?? ''}
                onChange={(event) => setLibraryId(event.currentTarget.value)}>
                <option value="">Select a library</option>
                {libraries?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
          )}
          {(serverUrl !== absUrl || (libraryId && libraryId !== absLibraryId) || apiKey) && <span className="status-pill status-pending">Unsaved changes</span>}          <button type="submit" disabled={!libraryId || (serverUrl === absUrl && libraryId === absLibraryId && !apiKey)}
            className="min-h-11 rounded-lg brand-action px-4 text-sm font-semibold disabled:opacity-60">
            {saving ? 'Checking…' : 'Verify and save Audiobookshelf'}
          </button>
        </fieldset>
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
