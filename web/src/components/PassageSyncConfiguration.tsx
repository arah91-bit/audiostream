import { useState, type FormEvent, type ReactNode } from 'react';
import type { ConfigurationView, InstallationConnectionStatus } from '@audiostream/shared';
import { api } from '../api';

const guide = 'https://github.com/arah91-bit/audiostream/wiki/Connect-local-speech-and-Ollama';
const inputClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';
const muted = 'text-sm text-[var(--text-secondary)]';

type Props = {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
};

function ConnectionStatus({ result, confirmed }: {
  result?: InstallationConnectionStatus;
  confirmed: string;
}) {
  return (
    <p role="status" className={muted}>
      {result?.status === 'connected' ? confirmed :
        result?.status === 'checking' ? 'Checking connection…' :
        result?.status === 'unavailable' ? result.diagnostic.message : 'Optional · Not connected'}
    </p>
  );
}

function SaveSettings({ children, label, settings, onSaved }: {
  children: (setField: (name: string, value: string) => void, draft: Record<string, string>) => ReactNode;
  label: string;
  settings: ConfigurationView['settings'];
  onSaved: Props['onSaved'];
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const patch = Object.fromEntries(Object.entries(draft).filter(([name, value]) => value.trim() !== settings[name]));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setMessage('');
    setFailure('');
    try {
      onSaved(await api.updateOwnerConfiguration(patch));
      setDraft({});
      setMessage('Settings saved.');
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'AudioStream could not save these settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save}>
      <fieldset disabled={saving} className="space-y-3">
        {children((name, value) => {
          setDraft((previous) => ({ ...previous, [name]: value }));
          setMessage('');
          setFailure('');
        }, { ...settings, ...draft })}
        <button type="submit" disabled={!Object.keys(patch).length}
          className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60">
          {saving ? 'Checking and saving…' : label}
        </button>
        {message && <p role="status" className={muted}>{message}</p>}
        {failure && <p role="alert" className="break-words text-sm">{failure}</p>}
      </fieldset>
    </form>
  );
}

export function PassageSyncConfiguration({ configuration, onSaved }: Props) {
  const { settings, connections } = configuration;
  return (
    <section aria-labelledby="passage-sync" className="space-y-5 border-t border-[var(--border-subtle)] pt-5">
      <div className="space-y-2">
        <h2 id="passage-sync" className="listening-title text-2xl">Passage sync</h2>
        <p className={muted}>Both services are optional. You can play audiobooks and use the reader without either connection.</p>
        <p className={muted}>Choose how AudioStream finds your place when you move between a paired EPUB, Speed Read, and the web player. Each listener keeps their own place.</p>
        <p className={muted}>Use addresses that the AudioStream server can reach on your private network.</p>
        <a className="inline-block text-sm text-[var(--accent)] underline underline-offset-4" href={guide}>
          Follow the step-by-step setup guide
        </a>
      </div>

      <SaveSettings label="Save reader availability" settings={settings} onSaved={onSaved}>
        {(set, values) => (
          <label className="flex items-center gap-3 text-sm font-semibold">
            <input type="checkbox" checked={values.webReaderEnabled !== 'false'}
              onChange={(event) => set('webReaderEnabled', String(event.target.checked))} />
            Show the ebook reader in the web and mobile apps
          </label>
        )}
      </SaveSettings>

      <SaveSettings label="Save sync preference" settings={settings} onSaved={onSaved}>
        {(set, values) => (
          <div className="space-y-1">
            <label className="block text-sm font-semibold" htmlFor="passage-sync-mode">Preferred sync mode</label>
            <select id="passage-sync-mode" aria-describedby="passage-sync-mode-help" className={inputClass}
              value={values.passageSyncMode ?? 'coarse'} onChange={(event) => set('passageSyncMode', event.target.value)}>
              <option value="coarse">Coarse sync — no AI services</option>
              <option value="fine">Fine sync — uses speech recognition</option>
            </select>
            <p id="passage-sync-mode-help" className={muted}>Coarse sync estimates your place from chapter names and progress. Fine sync uses short transcriptions to find a closer passage when the audio and ebook can be matched.</p>
          </div>
        )}
      </SaveSettings>

      <div className="space-y-3 rounded-lg border border-[var(--border-subtle)] p-4">
        <h3 className="font-semibold">Speech recognition</h3>
        <p className={muted}>Turns a short audiobook clip into text for Fine sync. Start with Speaches and its Faster Whisper model. Choose Pilot voice service if you already run the pilot’s voice server.</p>
        <ConnectionStatus result={connections?.speech}
          confirmed={settings.speechProvider === 'pilot-voice' ? 'Voice service reachable.' : 'Speech model found.'} />
        <SaveSettings label="Save speech connection" settings={settings} onSaved={onSaved}>
          {(set, values) => (
            <>
              <label className="block space-y-1 text-sm font-semibold">
                <span>Speech provider</span>
                <select className={inputClass} value={values.speechProvider ?? 'speaches'} onChange={(event) => set('speechProvider', event.target.value)}>
                  <option value="speaches">Speaches (Faster Whisper)</option>
                  <option value="pilot-voice">Pilot voice service</option>
                </select>
              </label>
              <label className="block space-y-1 text-sm font-semibold">
                <span>Speech server URL</span>
                <input type="url" className={inputClass} value={values.speechUrl ?? ''} maxLength={2048}
                  placeholder={values.speechProvider === 'pilot-voice' ? 'http://voice:8001' : 'http://speaches:8000'}
                  onChange={(event) => set('speechUrl', event.target.value)} />
              </label>
              {values.speechProvider !== 'pilot-voice' && (
                <label className="block space-y-1 text-sm font-semibold">
                  <span>Speech model</span>
                  <input className={inputClass} value={values.speechModel ?? 'Systran/faster-whisper-small'} required
                    maxLength={200} onChange={(event) => set('speechModel', event.target.value)} />
                </label>
              )}
            </>
          )}
        </SaveSettings>
      </div>

      <div className="space-y-3 rounded-lg border border-[var(--border-subtle)] p-4">
        <h3 className="font-semibold">Local language model (Ollama)</h3>
        <p className={muted}>Helps choose between similar passages when the transcript matches more than one. Fine sync can use transcript matching without Ollama. If speech recognition is unavailable, AudioStream uses an existing passage map or Coarse sync.</p>
        <ConnectionStatus result={connections?.ollama} confirmed="Ollama model found." />
        <SaveSettings label="Save Ollama connection" settings={settings} onSaved={onSaved}>
          {(set, values) => (
            <>
              <label className="block space-y-1 text-sm font-semibold">
                <span>Ollama server URL</span>
                <input type="url" className={inputClass} value={values.ollamaUrl ?? ''} placeholder="http://ollama:11434"
                  maxLength={2048} onChange={(event) => set('ollamaUrl', event.target.value)} />
              </label>
              <label className="block space-y-1 text-sm font-semibold">
                <span>Ollama model</span>
                <input className={inputClass} value={values.ollamaModel ?? 'qwen3:4b-instruct'} required
                  maxLength={200} onChange={(event) => set('ollamaModel', event.target.value)} />
              </label>
            </>
          )}
        </SaveSettings>
      </div>
      <p className={muted}>To disconnect a service, clear its server URL and save that connection.</p>
    </section>
  );
}
