import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

const inputClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';
const buttonClass = 'min-h-11 rounded-lg border border-[var(--border-subtle)] px-4 text-sm font-semibold disabled:opacity-60';

export function SabnzbdConfiguration({ configuration, onSaved }: Props) {
  const [urlDraft, setUrlDraft] = useState<string>();
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const savedUrl = configuration.settings.sabnzbdUrl ?? '';
  const savedKey = configuration.secretsConfigured.sabnzbdApiKey;
  const status = configuration.connections?.sabnzbd?.status;
  const url = urlDraft ?? savedUrl;

  async function update(patch: Record<string, string>) {
    setSaving(true);
    setError('');
    try {
      onSaved(await api.updateOwnerConfiguration(patch));
      setUrlDraft(undefined);
      setKey('');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'AudioStream could not save SABnzbd settings.');
    } finally {
      setSaving(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void update({ sabnzbdUrl: url, ...(key.trim() && { sabnzbdApiKey: key }) });
  }

  return (
    <section aria-labelledby="sabnzbd-configuration" className="space-y-3">
      <h2 id="sabnzbd-configuration" className="listening-title text-2xl">SABnzbd</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Downloads personal Prowlarr NZBs locally. Imports also require a read-only completed download mount
        and a writable audiobook destination on the server.
      </p>
      <form onSubmit={save} className="space-y-3">
        <label className="block space-y-1 text-sm font-semibold">
          <span>Local SABnzbd URL</span>
          <input type="url" value={url} onChange={(event) => setUrlDraft(event.currentTarget.value)}
            placeholder="http://sabnzbd:8080" autoComplete="url" maxLength={2048}
            disabled={saving} required className={inputClass} />
        </label>
        <label className="block space-y-1 text-sm font-semibold">
          <span>SABnzbd API key</span>
          <input type="password" value={key} onChange={(event) => setKey(event.currentTarget.value)}
            placeholder={savedKey ? 'API key saved' : undefined} autoComplete="new-password" maxLength={2048}
            disabled={saving} required={!savedKey} className={inputClass} />
        </label>
        <div className="flex flex-wrap gap-3">
          <button type="submit" disabled={saving || (!key.trim() && url === savedUrl)} className={buttonClass}>
            Save SABnzbd settings
          </button>
          {(savedUrl || savedKey) && (
            <button type="button" disabled={saving} className={buttonClass}
              onClick={() => void update({ sabnzbdUrl: '', sabnzbdApiKey: '' })}>
              Disable SABnzbd
            </button>
          )}
        </div>
        {status === 'connected' && <p role="status" className="text-sm">SABnzbd connection verified.</p>}
        {status === 'unavailable' && <p role="status" className="text-sm">SABnzbd is unavailable.</p>}
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
