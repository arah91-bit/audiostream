import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

export function GoogleBooksConfiguration({ configuration, onSaved }: Props) {
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const keySaved = configuration.secretsConfigured.googleBooksApiKey;

  async function saveKey(value: string) {
    setSaving(true);
    setMessage('');
    setError('');
    try {
      onSaved(await api.updateOwnerConfiguration({ googleBooksApiKey: value }));
      setKey('');
      setMessage(value ? 'Google Books API key saved.' : 'Google Books API key removed.');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'AudioStream could not save the Google Books API key.');
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void saveKey(key.trim());
  }

  return (
    <section aria-labelledby="google-books-configuration" className="space-y-3">
      <h2 id="google-books-configuration" className="listening-title text-2xl">Google Books</h2>
      <form onSubmit={submit} className="space-y-3">
        <label className="block space-y-1 text-sm font-semibold">
          <span>Google Books API key</span>
          <input
            type="password"
            value={key}
            onChange={(event) => setKey(event.currentTarget.value)}
            placeholder={keySaved ? 'Key saved' : undefined}
            aria-describedby="google-books-key-description"
            autoComplete="new-password"
            maxLength={256}
            disabled={saving}
            className="min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3"
          />
        </label>
        <p id="google-books-key-description" className="text-sm text-[var(--text-secondary)]">
          Google Books adds book details to verified audiobooks. Audiobook discovery requires another source,
          such as Audiobookshelf or Spokarr.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={saving || !key.trim()}
            className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60"
          >
            {saving ? 'Saving…' : 'Save Google Books API key'}
          </button>
          {keySaved && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveKey('')}
              className="min-h-11 px-2 text-sm font-semibold text-[var(--accent)]"
            >
              Remove key
            </button>
          )}
        </div>
        {message && <p role="status" className="text-sm">{message}</p>}
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
