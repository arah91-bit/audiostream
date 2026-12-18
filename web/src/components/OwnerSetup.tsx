import { useEffect, useState, type FormEvent } from 'react';
import { OwnerConfiguration } from './OwnerConfiguration';
import { InstallationVersion } from './InstallationVersion';

const issueCodeCommand = 'docker compose exec audiostream node server/dist/owner-cli.js code';

type Session = 'checking' | 'anonymous' | 'owner' | 'unavailable';

export function OwnerSetup() {
  const [session, setSession] = useState<Session>('checking');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/owner/session', { signal: controller.signal })
      .then((response) => {
        if (response.status === 204) setSession('owner');
        else if (response.status === 401) setSession('anonymous');
        else setSession('unavailable');
      })
      .catch(() => {
        if (!controller.signal.aborted) setSession('unavailable');
      });
    return () => controller.abort();
  }, []);

  async function claim(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch('/api/owner/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (response.status === 204) {
        setCode('');
        setSession('owner');
      } else if (response.status === 401) {
        setError('That code is invalid, expired, or already used. Generate a fresh code on the server.');
      } else {
        setError('The server could not verify the code. Try again.');
      }
    } catch {
      setError('The server is unavailable. Try again when it reconnects.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="owner-dashboard mx-auto max-w-6xl px-5 pb-12 pt-8 sm:px-10 sm:pt-14">
      <header className="mb-10 flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-5">
        <InstallationVersion />
        <a className="text-sm text-[var(--text-secondary)] underline underline-offset-4" href="/">
          Open player
        </a>
      </header>
      <h1 className="listening-title text-4xl">Owner dashboard</h1>
      {session === 'checking' && <p className="mt-4" role="status">Checking owner access…</p>}
      {session === 'unavailable' && (
        <p className="mt-4" role="alert">Owner access is unavailable. Reload this page to try again.</p>
      )}
      {session === 'owner' && <OwnerConfiguration />}
      {session === 'anonymous' && (
        <form className="mt-5 space-y-5" onSubmit={claim}>
          <div className="space-y-3 text-[var(--text-secondary)]">
            <p>For a new installation, open the AudioStream container in Docker Desktop. In Files, open /app/data/first-run-code.txt and copy the code. It lasts 10 minutes. Restart the container to renew an unused first-run code.</p>
            <p>For terminal setup or owner recovery, generate a fresh code on the Docker host.</p>
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-sm text-[var(--text-primary)]"><code>{issueCodeCommand}</code></pre>
          </div>
          <div className="flex flex-col gap-2">
            <label className="text-sm font-semibold" htmlFor="owner-code">One-time owner code</label>
            <input
              id="owner-code"
              type="password"
              name="code"
              autoComplete="off"
              value={code}
              onChange={(event) => setCode(event.currentTarget.value)}
              required
              className="min-h-11 w-full max-w-xs rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3"
            />
          </div>
          <button
            type="submit"
            disabled={submitting || !code.trim()}
            className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60"
          >
            {submitting ? 'Verifying code…' : 'Open dashboard'}
          </button>
          {error && <p role="alert">{error}</p>}
        </form>
      )}
    </main>
  );
}
