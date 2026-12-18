import { useState, type FormEvent } from 'react';
import { Headphones } from 'lucide-react';
import type { AuthUser } from '@audiostream/shared';
import { api } from '../api';

interface Props {
  onSuccess: (user: AuthUser) => void;
  onCancel?: () => void;
}

export function LoginView({ onSuccess, onCancel }: Props) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await api.login(username, password);
      onSuccess(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="min-h-dvh flex items-center justify-center px-6 py-12 bg-gradient-to-b from-[#090b10] via-[#0e131f] to-[#090b10]">
      <div className="w-full max-w-sm rounded-3xl bg-zinc-900/80 border border-white/10 p-8 shadow-2xl backdrop-blur">
        <div className="flex flex-col items-center text-center mb-8">
          <div className="w-14 h-14 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center mb-4">
            <Headphones className="w-7 h-7 text-amber-400" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white">
            AudioStream
          </h1>
          <p className="text-sm text-zinc-400 mt-1">
            Sign in with your Audiobookshelf account
          </p>
        </div>

        <form aria-describedby={error ? 'login-error' : undefined} onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="login-username" className="block text-xs font-medium text-zinc-400 mb-1.5">
              Username
            </label>
            <input
              id="login-username"
              name="username"
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full rounded-xl bg-zinc-950/80 border border-white/10 px-4 py-3 text-sm text-white placeholder-zinc-400 focus:outline-none focus:border-amber-500/60"
              placeholder="Username"
            />
          </div>

          <div>
            <label htmlFor="login-password" className="block text-xs font-medium text-zinc-400 mb-1.5">
              Password
            </label>
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-xl bg-zinc-950/80 border border-white/10 px-4 py-3 text-sm text-white placeholder-zinc-400 focus:outline-none focus:border-amber-500/60"
              placeholder="Password"
            />
          </div>

          {error && (
            <div role="alert" id="login-error" className="rounded-xl bg-red-500/10 border border-red-500/30 px-3.5 py-2.5 text-xs text-red-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-zinc-950 font-semibold py-3 text-sm transition cursor-pointer"
          >
            {loading ? 'Signing in…' : 'Sign In'}
          </button>
          {onCancel && (
            <button type="button" onClick={onCancel} className="w-full text-sm text-zinc-300">
              Continue offline
            </button>
          )}
        </form>
      </div>
    </main>
  );
}
