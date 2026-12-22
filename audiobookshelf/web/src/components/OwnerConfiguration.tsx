import { ProviderPanel } from './ProviderPanel';
import { PassageSyncConfiguration } from './PassageSyncConfiguration';
import { Reports } from './Reports';
import { IndexerPriorities } from './IndexerPriorities';
import { OwnerActivity } from './OwnerActivity';
import { GoogleBooksConfiguration } from './GoogleBooksConfiguration';
import { useEffect, useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';
import { AudnexusConfiguration } from './AudnexusConfiguration';
import { HardcoverConfiguration } from './HardcoverConfiguration';
import { AudiobookDbConfiguration } from './AudiobookDbConfiguration';
import { AudiobookshelfConfiguration } from './AudiobookshelfConfiguration';
import { OwnerBookGrouping } from './OwnerBookGrouping';
import { OwnerEbookImports } from './OwnerEbookImports';
import { OwnerRecordingRequests } from './OwnerRecordingRequests';
import { InstallationSecrets } from './InstallationSecrets';
import { LibrivoxConfiguration } from './LibrivoxConfiguration';
import { QualityProfileConfiguration } from './QualityProfileConfiguration';
import { SpokarrConfiguration } from './SpokarrConfiguration';
import { SabnzbdConfiguration } from './SabnzbdConfiguration';
import { PersonalTorrentConfiguration } from './PersonalTorrentConfiguration';

const serviceNames: Record<string, string> = {
  audiobookshelf: 'Audiobookshelf',
  spokarr: 'Spokarr',
  pushbullet: 'Pushbullet',
  sabnzbd: 'SABnzbd',
  speech: 'Speech recognition',
  ollama: 'Ollama',
};

function downloaderStatus(connections: ConfigurationView['connections']) {
  const states = ['personalProwlarr', 'qBittorrent', 'personalTorrentImport']
    .map(name => connections[name]?.status ?? 'unconfigured');
  return (['unavailable', 'unconfigured', 'checking'] as const).find(state => states.includes(state)) ?? 'connected';
}

const sections = {
  overview: 'Overview', queue: 'Queue', ebooks: 'Ebook imports', history: 'History', library: 'Library & pairing',
  reports: 'Needs review', sources: 'Sources', profiles: 'Profiles', grouping: 'Book grouping', passage: 'Passage sync', installation: 'Installation & notifications',
};
type Section = keyof typeof sections;
function selectedSection(): Section {
  const key = window.location.hash.slice(1);
  return Object.hasOwn(sections, key) ? key as Section : 'overview';
}

export function OwnerConfiguration() {
  const [section, setSection] = useState(selectedSection);
  useEffect(() => {
    const navigate = () => setSection(selectedSection());
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  const [configuration, setConfiguration] = useState<ConfigurationView | null>(null);
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const current = await api.ownerConfiguration(controller.signal);
        if (controller.signal.aborted) return;
        setConfiguration(current);
        setRefreshError(false);
      } catch {
        if (!controller.signal.aborted) setRefreshError(true);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 2000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [saving]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft === undefined) return;
    setSaving(true);
    setSaveError('');
    try {
      setConfiguration(await api.updateOwnerConfiguration({ listenerUrl: draft }));
      setDraft(undefined);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'AudioStream could not save the listener URL.');
    } finally {
      setSaving(false);
    }
  }

  const listenerUrl = configuration?.settings.listenerUrl ?? '';
  const diagnostic = configuration?.diagnostic;
  const candidateChecks = Object.entries(configuration?.candidateConnections ?? {});

  return (
    <div className="mt-6 grid min-w-0 grid-cols-1 gap-8 [overflow-wrap:anywhere] md:grid-cols-[13rem_minmax(0,1fr)]">
      <nav aria-label="Dashboard sections">
        <select aria-label="Dashboard section" className="w-full rounded border bg-[var(--bg-surface)] p-3 md:hidden" value={section}
          onChange={event => { window.location.hash = event.target.value; }}>
          {Object.entries(sections).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <div className="sticky top-4 hidden space-y-1 md:block">
          {Object.entries(sections).map(([key, label]) => <a key={key} href={`#${key}`}
            aria-current={section === key ? 'page' : undefined}
            className="block rounded px-3 py-2 aria-[current=page]:bg-[var(--bg-surface)] aria-[current=page]:font-bold">{label}</a>)}
        </div>
      </nav>
      <div className="min-w-0 space-y-6">
      {refreshError && <p role="alert">AudioStream could not load the current configuration. Retrying…</p>}
      {!configuration && !refreshError && <p role="status">Loading configuration…</p>}
      {diagnostic && (
        <div role="alert" className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <p>AudioStream kept the last valid configuration.</p>
          {candidateChecks.length ? (
            <ul aria-label="File edit connection checks" className="mt-1 space-y-1 text-sm">
              {candidateChecks.map(([service, result]) => (
                <li key={service} className="break-words">
                  {serviceNames[service] ?? service} · {result.status === 'unavailable'
                    ? <><code>{result.diagnostic.file}</code> · <code>{result.diagnostic.setting}</code> · {result.diagnostic.message}</>
                    : 'Connection check passed'}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 break-words text-sm">
              <code>{diagnostic.file}</code> · <code>{diagnostic.setting}</code> · {diagnostic.message}
            </p>
          )}
        </div>
      )}
      {configuration && (section === 'overview' || section === 'queue' || section === 'history') && <OwnerActivity section={section} />}
      {configuration && section === 'reports' && <Reports />}
      {configuration && section === 'ebooks' && <OwnerEbookImports alertsConfigured={configuration.secretsConfigured.pushbulletApiKey} />}
      <div hidden={section !== 'library'} className="space-y-6">
      {configuration && (
        <section aria-labelledby="listener-access" className="space-y-5">
          <h2 id="listener-access" className="listening-title text-2xl">Listener access</h2>
          <form onSubmit={save} className="space-y-3">
            <label className="block text-sm font-semibold" htmlFor="listener-url">Listener URL</label>
            <p id="listener-url-help" className="text-sm text-[var(--text-secondary)]">
              Use the address your listeners can reach on your network, VPN, or public domain.
            </p>
            <div className="flex flex-wrap gap-3">
              <input
                id="listener-url"
                type="url"
                value={draft ?? listenerUrl}
                onChange={(event) => setDraft(event.currentTarget.value)}
                aria-describedby="listener-url-help"
                placeholder="https://books.example.com"
                autoComplete="url"
                required
                maxLength={2048}
                disabled={saving}
                className="min-h-11 w-full flex-1 basis-64 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3"
              />
              <button
                type="submit"
                disabled={saving || !draft?.trim() || draft === listenerUrl}
                className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60"
              >
                {saving ? 'Saving…' : 'Save listener URL'}
              </button>
            </div>
            {saveError && <p className="break-words text-sm" role="alert">{saveError}</p>}
          </form>
          {listenerUrl && (
            <div className="flex flex-wrap items-center gap-5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <img
                key={listenerUrl}
                src="/api/owner/configuration/pairing-qr"
                alt="Listener pairing QR code"
                width={160}
                height={160}
                className="rounded bg-white"
              />
              <div className="min-w-0 flex-1 basis-52 space-y-2">
                <h3 className="text-sm font-semibold">Pairing link</h3>
                <a href={listenerUrl} className="break-all text-sm text-[var(--accent)] underline underline-offset-4">
                  {listenerUrl}
                </a>
                <a
                  href={`audiostream://pair?url=${encodeURIComponent(listenerUrl)}`}
                  className="block text-sm text-[var(--accent)] underline underline-offset-4"
                >
                  Open in AudioStream
                </a>
              </div>
            </div>
          )}
        </section>
      )}
      {configuration && <AudiobookshelfConfiguration configuration={configuration} onSaved={setConfiguration} />}
      </div>
      <div hidden={section !== 'sources'} className="space-y-6 [&_fieldset]:min-w-0 [&_legend]:max-w-full">
      <h2 className="listening-title text-2xl">Sources</h2>
      <p className="text-sm text-[var(--text-secondary)]">Open a provider to check its connection or edit its settings. Unsaved edits stay here until you leave the dashboard.</p>
      {configuration && section === 'sources' && <IndexerPriorities />}
      {configuration && <ProviderPanel title="Spokarr" form={SpokarrConfiguration}
        status={configuration.connections?.spokarr?.status ?? 'Unconfigured'} configuration={configuration} onSaved={setConfiguration} />}
      {configuration?.connections?.personalProwlarr && configuration.connections.qBittorrent && <ProviderPanel title="Personal downloaders" form={PersonalTorrentConfiguration}
        status={downloaderStatus(configuration.connections)} configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <ProviderPanel title="AudiobookDB" form={AudiobookDbConfiguration}
        status={configuration.settings.audiobookDbAgreementConfirmed === 'true' ? 'Enabled' : 'Off'} configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <ProviderPanel title="Audnexus" form={AudnexusConfiguration}
        status={configuration.settings.audnexusEnabled === 'true' ? 'Enabled' : 'Off'} configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <ProviderPanel title="Google Books" form={GoogleBooksConfiguration}
        status={configuration.secretsConfigured.googleBooksApiKey ? 'Configured' : 'No API key'} configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <ProviderPanel title="Hardcover" form={HardcoverConfiguration}
        status={configuration.settings.hardcoverEnabled === 'true' ? 'Enabled' : 'Off'} configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <ProviderPanel title="LibriVox" form={LibrivoxConfiguration}
        status={configuration.settings.librivoxEnabled === 'true' ? 'Enabled' : 'Off'} configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <ProviderPanel title="SABnzbd" form={SabnzbdConfiguration}
        status={configuration.connections?.sabnzbd?.status ?? 'Unconfigured'} configuration={configuration} onSaved={setConfiguration} />}
      </div>
      {configuration && section === 'passage' && <PassageSyncConfiguration configuration={configuration} onSaved={setConfiguration} />}
      <div hidden={section !== 'installation'} className="space-y-6">
      {configuration && <InstallationSecrets configuration={configuration} onSaved={setConfiguration} />}
      </div>
      <div hidden={section !== 'profiles'} className="space-y-6">
      {configuration && <QualityProfileConfiguration />}
      </div>
      <div hidden={section !== 'queue'} className="space-y-6">
      {configuration && <OwnerRecordingRequests />}
      </div>
      <div hidden={section !== 'grouping'} className="space-y-6">
      {configuration && <OwnerBookGrouping />}
      </div>
      {configuration && section === 'overview' && (
        <footer className="space-y-3 border-t border-[var(--border-subtle)] pt-5">
          <p id="setup-readiness" role="status" className="text-sm text-[var(--text-secondary)]">
            {configuration.ready ? 'Setup ready' : 'Open Library & pairing and verify Audiobookshelf to continue.'}
          </p>
          <button
            type="button"
            disabled={!configuration.ready}
            aria-describedby="setup-readiness"
            onClick={() => window.location.assign('/')}
            className="min-h-11 rounded-lg border border-transparent bg-[var(--accent)] px-5 text-sm font-semibold text-[var(--accent-contrast)] disabled:border-[var(--border-subtle)] disabled:bg-[var(--bg-surface)] disabled:text-[var(--text-secondary)]"
          >
            Continue to player
          </button>
        </footer>
      )}
      </div>
    </div>
  );
}
