import { ProviderPanel } from './ProviderPanel';
import { useEffect, useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api, type ServerStatus } from '../api';
import { OwnerUsers } from './OwnerUsers';
import { OwnerRollout } from './OwnerRollout';
import { OwnerLibrary, OwnerListeners } from './OwnerListeners';
import { AudiobookshelfConfiguration } from './AudiobookshelfConfiguration';
import { OwnerEbookImports } from './OwnerEbookImports';
import { PassageSyncConfiguration } from './PassageSyncConfiguration';
import { InstallationSecrets } from './InstallationSecrets';
import { SpokarrConfiguration } from './SpokarrConfiguration';

const serviceNames: Record<string, string> = {
  audiobookshelf: 'Audiobookshelf',
  spokarr: 'Spokarr',
  pushbullet: 'Pushbullet',
  speech: 'Speech recognition',
  ollama: 'Ollama',
};

export function OwnerConfiguration() {
  const [configuration, setConfiguration] = useState<ConfigurationView | null>(null);
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [issues, setIssues] = useState(0);
  const [pending, setPending] = useState(0);
  const [status, setStatus] = useState<ServerStatus>();

  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      void api.status(controller.signal).then(result => {
        if (!controller.signal.aborted) setStatus(result);
      }).catch(() => {});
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
  const standalone = status?.mode === 'standalone';
  const ready = status?.libraryReady ?? configuration?.ready;

  return (
    <div className="mt-6 space-y-6">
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
      {configuration && status && (
        <>
          <div className="space-y-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-sm">
            <h2 className="font-semibold">{standalone ? 'Standalone server' : 'Migration in progress'}</h2>
            <p>{status.libraryReady ? 'Library connected' : 'Library unavailable'} · {status.spokarr ? 'Book requests enabled' : 'Book requests unavailable'}</p>
            {!standalone && <p className="text-[var(--text-secondary)]">Keep Audiobookshelf running while you verify logins and move the library.</p>}
          </div>
          <nav aria-label="Setup tasks" className="flex flex-wrap gap-2 text-sm">
            {issues > 0 && <a className="status-pill status-error" href="#scan-issues" onClick={() => document.querySelector('details#scan-issues')?.setAttribute('open','')}>{issues} scan issues</a>}
            {pending > 0 && <a className="status-pill status-pending" href="#users">{pending} pending listeners</a>}
            <a href={standalone ? '#local-library' : '#listener-access'} className="player-sheet-button">Library</a>
            <a href="#users" className="player-sheet-button">Users</a>
            <a href="#listener-access" className="player-sheet-button">Listener access</a>
            <a href="#optional-services" className="player-sheet-button">Optional services</a>
          </nav>
          {standalone && <OwnerLibrary onIssues={setIssues} />}
          {!standalone && status.rollout
            ? <><OwnerUsers /><OwnerRollout /></>
            : <OwnerListeners key={status.mode} standalone={standalone} onPending={setPending} />}
        </>
      )}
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
              {draft !== undefined && draft !== listenerUrl && <span className="status-pill status-pending">Unsaved changes</span>}
              <button
                type="submit"
                disabled={saving || !draft?.trim() || draft === listenerUrl}
                className="min-h-11 rounded-lg brand-action px-4 text-sm font-semibold disabled:opacity-60"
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
      {configuration && <h2 id="optional-services" className="listening-title text-2xl">Optional services</h2>}
      {configuration && status?.mode === 'migration' && <AudiobookshelfConfiguration configuration={configuration} onSaved={setConfiguration} />}
      {configuration?.connections?.spokarr && <ProviderPanel title="Spokarr" form={SpokarrConfiguration}
        status={configuration.connections?.spokarr?.status ?? 'Unconfigured'} configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <OwnerEbookImports alertsConfigured={configuration.secretsConfigured.pushbulletApiKey} />}
      {configuration && <PassageSyncConfiguration configuration={configuration} onSaved={setConfiguration} />}
      {configuration && <InstallationSecrets configuration={configuration} onSaved={setConfiguration} />}
      {configuration && (
        <footer className="space-y-3 border-t border-[var(--border-subtle)] pt-5">
          <p id="setup-readiness" role="status" className="text-sm text-[var(--text-secondary)]">
            {ready ? 'Library ready' : 'Check the library connection to continue.'}
          </p>
          <button
            type="button"
            disabled={!ready}
            aria-describedby="setup-readiness"
            onClick={() => window.location.assign('/')}
            className="min-h-11 rounded-lg border border-transparent brand-action px-5 text-sm font-semibold disabled:opacity-60"
          >
            Continue to player
          </button>
        </footer>
      )}
    </div>
  );
}
