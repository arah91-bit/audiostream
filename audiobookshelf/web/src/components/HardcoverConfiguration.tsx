import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

export function HardcoverConfiguration({ configuration, onSaved }: Props) {
  const [enabledDraft, setEnabledDraft] = useState<boolean>();
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const enabled = configuration.settings.hardcoverEnabled === 'true';
  const tokenSaved = configuration.secretsConfigured.hardcoverToken;
  const searchEnabled = enabledDraft ?? enabled;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const patch: Record<string, string> = { hardcoverEnabled: String(searchEnabled) };
    if (token.trim()) patch.hardcoverToken = token;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      onSaved(await api.updateOwnerConfiguration(patch));
      setEnabledDraft(undefined);
      setToken('');
      setMessage(searchEnabled ? 'Hardcover search enabled.' : 'Hardcover search disabled.');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'AudioStream could not save Hardcover settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="hardcover-configuration" className="space-y-3">
      <h2 id="hardcover-configuration" className="listening-title text-2xl">Hardcover</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Adds editions with verified audiobook format to search. Playback uses Audiobookshelf and imports
        require a configured acquisition service.{' '}
        <a href="https://hardcover.app/account/api" className="text-[var(--accent)] underline">Get a Hardcover API token</a>
      </p>
      <form onSubmit={save} className="space-y-3">
        <label className="block space-y-1 text-sm font-semibold">
          <span>Hardcover API token</span>
          <input
            type="password"
            value={token}
            onChange={(event) => setToken(event.currentTarget.value)}
            placeholder={tokenSaved ? 'Token saved' : undefined}
            autoComplete="new-password"
            maxLength={4096}
            required={searchEnabled && !tokenSaved}
            disabled={saving}
            className="min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3"
          />
        </label>
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            checked={searchEnabled}
            onChange={(event) => setEnabledDraft(event.currentTarget.checked)}
            disabled={saving}
          />
          <span>Enable audiobook search</span>
        </label>
        <button
          type="submit"
          disabled={saving || (searchEnabled === enabled && !token.trim())}
          className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60"
        >
          {saving ? 'Saving…' : 'Save Hardcover settings'}
        </button>
        {message && <p role="status" className="text-sm">{message}</p>}
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
