import { useEffect, useState } from 'react';
import type { AuthSession, AuthSessionsResponse } from '@audiostream/shared';
import { api } from '../api';

const actionStyle =
  'rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-2 text-xs font-medium cursor-pointer disabled:opacity-50';

export function AuthSessions({
  isOnline,
  onSignedOut,
}: {
  isOnline: boolean;
  onSignedOut: () => void;
}) {
  const [result, setResult] = useState<AuthSessionsResponse | null>(null);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!isOnline) return;
    let active = true;
    setLoadError(false);
    api.authSessions()
      .then((sessions) => {
        if (typeof sessions?.supported !== 'boolean' || !Array.isArray(sessions.sessions)) {
          throw new Error('Invalid Audiobookshelf session list');
        }
        if (active) setResult(sessions);
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [isOnline, reload]);

  async function revoke(session: AuthSession) {
    setBusy(true);
    setMessage('');
    try {
      const { signedOut } = await api.revokeAuthSession(session.id);
      if (signedOut) onSignedOut();
      else {
        setResult((current) => current && {
          ...current,
          sessions: current.sessions.filter(({ id }) => id !== session.id),
        });
        setMessage('Session revoked');
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not revoke the session.');
    } finally {
      setBusy(false);
    }
  }

  async function signOutAll() {
    setBusy(true);
    setMessage('');
    try {
      await api.logout(true);
      onSignedOut();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not sign out all devices.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="auth-sessions-heading"
      className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3"
    >
      <h2
        id="auth-sessions-heading"
        className="text-sm font-semibold text-[var(--text-primary)]"
      >
        Active Audiobookshelf sessions
      </h2>
      {!isOnline && <p className="text-xs text-[var(--text-secondary)]">Connect to manage sessions.</p>}
      {isOnline && loadError && (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-xs text-[var(--text-secondary)]">
            Could not load Audiobookshelf sessions.
          </p>
          <button type="button" className={actionStyle} onClick={() => setReload(reload + 1)}>
            Try again
          </button>
        </div>
      )}
      {isOnline && !loadError && !result && (
        <p role="status" className="text-xs text-[var(--text-secondary)]">Loading sessions…</p>
      )}
      {result && !result.supported && (
        <p className="text-xs text-[var(--text-secondary)]">Session management is unavailable for this sign-in.</p>
      )}
      {result?.supported && !result.sessions.length && (
        <p className="text-xs text-[var(--text-secondary)]">No active sessions.</p>
      )}
      {!!result?.sessions.length && (
        <ul className="space-y-2">
          {result.sessions.map((session) => (
            <li
              key={session.id}
              className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] p-3"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-[var(--text-primary)]" title={session.device}>
                  {session.device}
                </p>
                <p className="text-xs text-[var(--text-secondary)]">
                  {[
                    session.current ? 'This device' : null,
                    session.ipAddress,
                    session.updatedAt ? `Last active ${new Date(session.updatedAt).toLocaleString()}` : null,
                  ].filter(Boolean).join(' · ')}
                </p>
              </div>
              <button
                type="button"
                aria-label={`Revoke ${session.device} session`}
                className={`${actionStyle} shrink-0`}
                disabled={busy || !isOnline}
                onClick={() => void revoke(session)}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {result?.supported && (
        confirmAll ? (
          <div className="space-y-2">
            <p className="text-sm">End all Audiobookshelf sessions?</p>
            <div className="flex gap-2">
              <button type="button" className={actionStyle} disabled={busy || !isOnline} onClick={() => void signOutAll()}>
                Confirm sign out
              </button>
              <button type="button" className={actionStyle} disabled={busy} onClick={() => setConfirmAll(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className={actionStyle} disabled={busy || !isOnline} onClick={() => setConfirmAll(true)}>
            Sign out all devices
          </button>
        )
      )}
      {message && <p role="status" className="text-xs text-[var(--text-secondary)]">{message}</p>}
    </section>
  );
}
