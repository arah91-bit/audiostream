import { useEffect, useState, type FormEvent } from 'react';
import type { AuthUser } from '@audiostream/shared';
import { api } from '../api';

const inputStyle = 'mt-1 block w-full min-h-11 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3';

export function ListenerMigration({ user }: { user: AuthUser }) {
  const [stage, setStage] = useState<'hidden' | 'prompt' | 'form' | 'done'>('hidden');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api.authMode(controller.signal).then(mode => {
      if (!controller.signal.aborted && mode.claimable) setStage('prompt');
    }).catch(() => {}); // Migration never blocks offline listening.
    return () => controller.abort();
  }, [user.id]);

  async function prepareLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaving(true);
    setError('');
    try {
      await api.claim(user.id, String(form.get('password')), String(form.get('new-password')) || undefined);
      setStage('done');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not verify your login. Try again.');
    } finally {
      setSaving(false);
    }
  }

  if (stage === 'hidden') return null;
  return (
    <section aria-label="Login migration" className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-sm">
      {stage === 'done' ? (
        <p role="status">Your AudioStream login is ready. Keep using your Audiobookshelf password until the server switches over.</p>
      ) : (
        <>
          <h2 className="font-semibold">Keep your login when AudioStream switches over</h2>
          <p className="text-[var(--text-secondary)]">
            Confirm your Audiobookshelf password once to keep your username <strong>{user.username}</strong> and listening history in AudioStream.
          </p>
          {stage === 'prompt' ? (
            <button type="button" className="font-semibold text-[var(--accent)]" onClick={() => setStage('form')}>Prepare my login</button>
          ) : (
            <form className="max-w-sm space-y-3" onSubmit={prepareLogin}>
              <input type="hidden" name="username" value={user.username} autoComplete="username" />
              <label className="block">
                Current Audiobookshelf password
                <input type="password" name="password" autoComplete="current-password" className={inputStyle} required />
              </label>
              <label className="block">
                New AudioStream password (optional)
                <input type="password" name="new-password" autoComplete="new-password" minLength={12} maxLength={1024} className={inputStyle} />
              </label>
              <p className="text-[var(--text-secondary)]">Leave this blank to keep your password, or choose a new one with at least 12 characters.</p>
              {error && <p role="alert">{error}</p>}
              <div className="flex flex-wrap items-center gap-4">
                <button type="submit" disabled={saving} className="min-h-11 rounded-xl brand-action px-4 font-semibold disabled:opacity-60">
                  {saving ? 'Verifying…' : 'Confirm password'}
                </button>
                <button type="button" disabled={saving} onClick={() => { setStage('prompt'); setError(''); }}>Cancel</button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
