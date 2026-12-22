import { useState, type FormEvent } from 'react';
import type { ConfigurationView, InstallationConnectionStatus } from '@audiostream/shared';
import { api } from '../api';

const fields = [
  { name: 'personalProwlarrUrl', label: 'Personal Prowlarr URL', type: 'url' },
  { name: 'personalProwlarrApiKey', label: 'Personal Prowlarr API key', type: 'password' },
  { name: 'qBittorrentUrl', label: 'Local qBittorrent URL', type: 'url' },
  { name: 'qBittorrentUsername', label: 'Local qBittorrent username', type: 'text' },
  { name: 'qBittorrentPassword', label: 'Local qBittorrent password', type: 'password' },
] as const;

function statusText(connection?: InstallationConnectionStatus): string {
  switch (connection?.status) {
    case 'connected': return 'Ready';
    case 'checking': return 'Checking…';
    case 'unavailable': return connection.diagnostic.message;
    default: return 'Setup required';
  }
}

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

export function PersonalTorrentConfiguration({ configuration, onSaved }: Props) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const connections = configuration.connections;
  if (!connections?.personalProwlarr || !connections.qBittorrent) return null;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError('');
    setResult('');
    try {
      onSaved(await api.updateOwnerConfiguration(draft));
      setDraft({});
      setResult('Personal connection settings saved.');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The personal connection settings could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  const downloadStatus = [connections.personalProwlarr, connections.qBittorrent, connections.personalTorrentImport]
    .find((connection) => connection?.status !== 'connected') ?? connections.personalTorrentImport;

  return (
    <section aria-labelledby="personal-torrent-connection" className="space-y-3">
      <h2 id="personal-torrent-connection" className="listening-title text-2xl">Personal Prowlarr and qBittorrent</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Personal torrents download through the local qBittorrent Web API. Downloading requires the completed, work and
        library mounts and an Audiobookshelf API key.
      </p>
      <dl className="space-y-1 text-sm" aria-live="polite">
        <div><dt className="inline font-semibold">Release search</dt> <dd className="inline">{statusText(connections.personalProwlarr)}</dd></div>
        <div><dt className="inline font-semibold">Local downloader</dt> <dd className="inline">{statusText(connections.qBittorrent)}</dd></div>
        <div><dt className="inline font-semibold">Torrent download and import</dt> <dd className="inline">{statusText(downloadStatus)}</dd></div>
      </dl>
      <form onSubmit={save} className="space-y-3">
        {fields.map(({ name, label, type }) => (
          <label key={name} className="block space-y-1 text-sm font-semibold">
            <span>{label}</span>
            <input
              type={type}
              autoComplete={type === 'url' ? 'url' : type === 'password' ? 'new-password' : 'off'}
              value={draft[name] ?? configuration.settings[name] ?? ''}
              placeholder={configuration.secretsConfigured[name] ? 'Saved' : undefined}
              onChange={(event) => setDraft({ ...draft, [name]: event.currentTarget.value })}
              maxLength={2048}
              disabled={saving}
              className="min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3"
            />
          </label>
        ))}
        <button
          type="submit"
          disabled={saving || !Object.keys(draft).length}
          className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60"
        >
          {saving ? 'Checking connections…' : 'Save personal connections'}
        </button>
        {result && <p role="status" className="text-sm">{result}</p>}
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </section>
  );
}
