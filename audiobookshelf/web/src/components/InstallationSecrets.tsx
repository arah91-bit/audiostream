import { useState, type FormEvent } from 'react';
import type { ConfigurationView } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  configuration: ConfigurationView;
  onSaved(configuration: ConfigurationView): void;
}

const inputClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';
const buttonClass = 'min-h-11 rounded-lg border border-[var(--border-subtle)] px-4 text-sm font-semibold disabled:opacity-60';

export function InstallationSecrets({ configuration, onSaved }: Props) {
  const [pushbulletApiKey, setPushbulletApiKey] = useState('');
  const [torboxApiKey, setTorboxApiKey] = useState('');
  const [sessionSecret, setSessionSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pushbullet = configuration.connections?.pushbullet;
  const pushbulletConfigured = configuration.secretsConfigured.pushbulletApiKey;
  const torboxConfigured = configuration.secretsConfigured.torboxApiKey;
  const sessionConfigured = configuration.secretsConfigured.sessionSecret;

  async function update(patch: Record<string, string>) {
    setSaving(true);
    setError('');
    try {
      onSaved(await api.updateOwnerConfiguration(patch));
      if ('pushbulletApiKey' in patch) setPushbulletApiKey('');
      if ('torboxApiKey' in patch) setTorboxApiKey('');
      if ('sessionSecret' in patch) setSessionSecret('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'AudioStream could not save the installation secrets.');
    } finally {
      setSaving(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const patch: Record<string, string> = {};
    if (pushbulletApiKey.trim()) patch.pushbulletApiKey = pushbulletApiKey;
    if (torboxApiKey.trim()) patch.torboxApiKey = torboxApiKey;
    if (sessionSecret.trim()) patch.sessionSecret = sessionSecret;
    void update(patch);
  }

  return (
    <details id="installation" className="space-y-3" open={configuration.restartRequired?.includes('sessionSecret') || undefined}>
      <summary className="listening-title cursor-pointer text-2xl">Optional settings</summary>
      <form onSubmit={save} className="space-y-4">
        <div className="space-y-2">
          <label className="block space-y-1 text-sm font-semibold">
            <span>Pushbullet access token {pushbulletConfigured && '(configured)'}</span>
            <input
              type="password"
              autoComplete="new-password"
              value={pushbulletApiKey}
              onChange={(event) => setPushbulletApiKey(event.currentTarget.value)}
              maxLength={4096}
              disabled={saving}
              className={inputClass}
            />
          </label>
          <p className="text-sm text-[var(--text-secondary)]">Optional. Sends alerts when an audiobook request fails or an ebook import needs attention.</p>
          {pushbullet?.status === 'unavailable' && <p role="status" className="text-sm">{pushbullet.diagnostic.message}</p>}
          {pushbulletConfigured && (
            <button type="button" disabled={saving} onClick={() => void update({ pushbulletApiKey: '' })} className={buttonClass}>
              Disable Pushbullet alerts
            </button>
          )}
        </div>
        <div className="space-y-2">
          <label className="block space-y-1 text-sm font-semibold">
            <span>TorBox API key {torboxConfigured && '(configured)'}</span>
            <input
              type="password"
              autoComplete="new-password"
              value={torboxApiKey}
              onChange={(event) => setTorboxApiKey(event.currentTarget.value)}
              maxLength={4096}
              disabled={saving}
              className={inputClass}
            />
          </label>
          <p className="text-sm text-[var(--text-secondary)]">
            AudioStream checks your TorBox account when a listener presses Play. Account imports need an
            Audiobookshelf API key and TorBox import directories on the server.
          </p>
          {torboxConfigured && (
            <button type="button" disabled={saving} onClick={() => void update({ torboxApiKey: '' })} className={buttonClass}>
              Disable TorBox acquisition
            </button>
          )}
        </div>
        <div className="space-y-2">
          <label className="block space-y-1 text-sm font-semibold">
            <span>Listener session secret {sessionConfigured && '(configured)'}</span>
            <input
              type="password"
              autoComplete="new-password"
              value={sessionSecret}
              onChange={(event) => setSessionSecret(event.currentTarget.value)}
              maxLength={4096}
              disabled={saving}
              className={inputClass}
            />
          </label>
          <p className="text-sm text-[var(--text-secondary)]">
            AudioStream generates this secret during setup. After you replace it and restart the server, listeners must sign in again.
          </p>
          {configuration.restartRequired?.includes('sessionSecret') && (
            <p role="status" className="text-sm font-semibold">Restart AudioStream to apply the listener session secret.</p>
          )}
        </div>
        <button type="submit" disabled={saving || (!pushbulletApiKey.trim() && !torboxApiKey.trim() && !sessionSecret.trim())} className={buttonClass}>
          {saving ? 'Saving…' : 'Save installation secrets'}
        </button>
        {error && <p role="alert" className="break-words text-sm">{error}</p>}
      </form>
    </details>
  );
}
