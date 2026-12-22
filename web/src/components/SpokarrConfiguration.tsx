import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

const statusLabels = {
  unconfigured: 'Optional. Book requests are off.',
  checking: 'Checking connection…',
  connected: 'Spokarr connection verified.',
  unavailable: 'Unavailable',
};

const inputClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

export function SpokarrConfiguration({ configuration, onSaved }: Props) {
  const [url, setUrl] = useState<string>();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState('');
  const connection = configuration.connections?.spokarr;
  const currentUrl = configuration.settings.spokarrUrl ?? '';
  const { spokarrAdminUser, spokarrAdminPass } = configuration.secretsConfigured;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const patch: Record<string, string> = {};
    if (url !== undefined && url !== currentUrl) patch.spokarrUrl = url;
    if (username) patch.spokarrAdminUser = username;
    if (password) patch.spokarrAdminPass = password;
    setSaving(true);
    setSaveError('');
    setSaved(false);
    try {
      onSaved(await api.updateOwnerConfiguration(patch));
      setUrl(undefined);
      setUsername('');
      setPassword('');
      setSaved(true);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'AudioStream could not save the Spokarr connection.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="spokarr-connection" className="space-y-3">
      <h2 id="spokarr-connection" className="listening-title text-2xl">Spokarr</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        AudioStream uses this service account to request audiobooks for your listeners.
      </p>
      {connection && (
        <div className="text-sm" role="status">
          <p>{statusLabels[connection.status]}</p>
          {connection.status === 'unavailable' && <p>{connection.diagnostic.message}</p>}
        </div>
      )}
      {spokarrAdminUser && spokarrAdminPass && (
        <p className="text-sm text-[var(--text-secondary)]">
          Service credentials are saved. Enter new values to replace them.
        </p>
      )}
      <form onSubmit={save} className="space-y-3">
        <label className="block space-y-1 text-sm font-semibold">
          <span>Spokarr server URL</span>
          <input
            type="url"
            value={url ?? currentUrl}
            onChange={(event) => setUrl(event.currentTarget.value)}
            placeholder="http://spokarr:5057"
            autoComplete="url"
            maxLength={2048}
            disabled={saving}
            className={inputClass}
          />
        </label>
        <label className="block space-y-1 text-sm font-semibold">
          <span>Service username</span>
          <input
            value={username}
            onChange={(event) => setUsername(event.currentTarget.value)}
            autoComplete="off"
            maxLength={2048}
            disabled={saving}
            className={inputClass}
          />
        </label>
        <label className="block space-y-1 text-sm font-semibold">
          <span>Service password</span>
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
            autoComplete="new-password"
            maxLength={2048}
            disabled={saving}
            className={inputClass}
          />
        </label>
        {((url !== undefined && url !== currentUrl) || username || password) && <span className="status-pill status-pending">Unsaved changes</span>}        <button
          type="submit"
          disabled={saving || ((url === undefined || url === currentUrl) && !username && !password)}
          className="min-h-11 rounded-lg brand-action px-4 text-sm font-semibold disabled:opacity-60"
        >
          {saving ? 'Checking Spokarr…' : 'Save Spokarr connection'}
        </button>
        <p role="status" className="text-sm font-semibold">
          {saved && (connection?.status === 'connected'
            ? 'Connection successful. Spokarr credentials saved.'
            : 'Spokarr settings saved.')}
        </p>
        {saveError && <p className="break-words text-sm" role="alert">{saveError}</p>}
      </form>
    </section>
  );
}
