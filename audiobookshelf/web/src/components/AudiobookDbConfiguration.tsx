import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

const fieldClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

export function AudiobookDbConfiguration({ configuration, onSaved }: Props) {
  const [confirmed, setConfirmed] = useState<boolean>();
  const [contact, setContact] = useState<string>();
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const enabled = configuration.settings.audiobookDbAgreementConfirmed === 'true';
  const savedContact = configuration.settings.audiobookDbContact ?? '';
  const configuredKey = configuration.secretsConfigured.audiobookDbApiKey;
  const confirmedAgreement = confirmed ?? enabled;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const patch: Record<string, string> = {
      audiobookDbAgreementConfirmed: String(confirmedAgreement),
    };
    if (contact !== undefined) patch.audiobookDbContact = contact;
    if (key.trim()) patch.audiobookDbApiKey = key;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      onSaved(await api.updateOwnerConfiguration(patch));
      setConfirmed(undefined);
      setContact(undefined);
      setKey('');
      setMessage(confirmedAgreement ? 'AudiobookDB search enabled.' : 'AudiobookDB search disabled.');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'AudioStream could not save AudiobookDB settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="audiobookdb-configuration" className="space-y-3">
      <h2 id="audiobookdb-configuration" className="listening-title text-2xl">AudiobookDB</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Adds audiobook recordings to search. Use an approved key under a written AudiobookDB agreement
        covering discovery and retention of factual recording metadata in AudioStream.{' '}
        <a href="https://audiobookdb.org/docs#eligibility-and-written-agreements"
          className="text-[var(--accent)] underline">AudiobookDB API access</a>
      </p>
      <form onSubmit={save} className="space-y-3">
        <label className="block space-y-1 text-sm font-semibold">
          <span>AudiobookDB API key</span>
          <input
            type="password"
            value={key}
            onChange={(event) => setKey(event.currentTarget.value)}
            placeholder={configuredKey ? 'Key saved' : undefined}
            autoComplete="new-password"
            maxLength={512}
            required={confirmedAgreement && !configuredKey}
            disabled={saving}
            className={fieldClass}
          />
        </label>
        <label className="block space-y-1 text-sm font-semibold">
          <span>AudiobookDB contact email</span>
          <input
            type="email"
            value={contact ?? savedContact}
            onChange={(event) => setContact(event.currentTarget.value)}
            autoComplete="email"
            maxLength={254}
            required={confirmedAgreement}
            disabled={saving}
            className={fieldClass}
          />
        </label>
        <label className="flex items-start gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={confirmedAgreement}
            onChange={(event) => setConfirmed(event.currentTarget.checked)}
            disabled={saving}
          />
          <span>Enable search and confirm that the written agreement permits searching and saving recording metadata.</span>
        </label>
        <button
          type="submit"
          disabled={saving || (confirmedAgreement === enabled && (contact ?? savedContact) === savedContact && !key.trim())}
          className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60"
        >
          {saving ? 'Saving…' : 'Save AudiobookDB settings'}
        </button>
        {message && <p role="status" className="text-sm">{message}</p>}
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
