import { PageTitle } from './Brand';
import { useEffect, useState, type FormEvent } from 'react';
import type { AuthUser } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  onSuccess: (user: AuthUser) => void;
  onCancel?: () => void;
}

export function LoginView({ onSuccess, onCancel }: Props) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [standalone, setStandalone] = useState<boolean>();
  const [recovering, setRecovering] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api.authMode(controller.signal)
      .then(mode => setStandalone(mode.standalone))
      .catch(() => {}); // Older servers still accept a normal sign-in.
    return () => controller.abort();
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = recovering
        ? await api.recover(username.trim(), code.trim(), password)
        : await api.login(username, password);
      onSuccess(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="sign-in min-h-dvh flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm rounded-3xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-6 sm:p-8 shadow-xl">
        <div className="flex flex-col items-center text-center gap-2 mb-6">
          <PageTitle>AudioStream</PageTitle>
          <p className="text-sm text-[var(--text-secondary)]">
            {recovering ? 'Ask your server owner for a one-time code to set your password.'
              : standalone === false ? 'Sign in with your Audiobookshelf account' : 'Sign in to your library'}
          </p>
        </div>

        <form aria-describedby={error ? 'login-error' : undefined} onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="listener-username" className="block mb-1.5">
              Username
            </label>
            <input
              id="listener-username"
              type="text"
              autoComplete="username"
              placeholder="Username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          {recovering && (
            <label className="block">
              One-time code
              <input type="password" autoComplete="one-time-code" required value={code}
                onChange={event => setCode(event.target.value)}
                className="mt-1.5" />
            </label>
          )}
          <div>
            <label htmlFor="listener-password" className="block mb-1.5">
              {recovering ? 'New password (at least 12 characters)' : 'Password'}
            </label>
            <input
              id="listener-password"
              type="password"
              autoComplete={recovering ? 'new-password' : 'current-password'}
              placeholder="Password"
              minLength={recovering ? 12 : undefined}
              maxLength={recovering ? 1024 : undefined}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          {error && (
            <div role="alert" id="login-error" className="rounded-xl status-error px-3.5 py-2.5 text-xs">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl brand-action disabled:opacity-50 py-3 text-sm transition cursor-pointer"
          >
            {loading ? 'Signing in…' : recovering ? 'Set password and sign in' : 'Sign In'}
          </button>
          {standalone && (
            <button type="button" disabled={loading} className="w-full text-sm text-[var(--accent)] font-semibold"
              onClick={() => {
                setRecovering(!recovering);
                setError(null);
                setPassword('');
                setCode('');
              }}>
              {recovering ? 'Back to sign in' : 'Set or reset password with a code'}
            </button>
          )}
          {onCancel && (
            <button type="button" onClick={onCancel} className="w-full text-sm text-[var(--text-secondary)]">
              Continue offline
            </button>
          )}
        </form>
      </div>
    </main>
  );
}
