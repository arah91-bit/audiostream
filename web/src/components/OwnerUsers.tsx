import { ChevronDown, Headphones, RefreshCw, UserPlus } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, formatDuration, type OwnerUser } from '../api';

const secondary = 'text-xs text-[var(--text-secondary)]';
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function elapsed(seconds: number) {
  return seconds > 0 && seconds < 60 ? `${Math.max(1, Math.floor(seconds))}s` : formatDuration(seconds);
}

function Timestamp({ value }: { value: number }) {
  return <time dateTime={new Date(value).toISOString()}>{date.format(value)}</time>;
}

const field = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3';
const action = 'flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-[var(--border-subtle)] px-3 text-sm font-semibold disabled:opacity-60';

function AddUser({ onClose, onCreated }: { onClose: () => void; onCreated: (username: string) => void }) {
  const [allowExplicit, setAllowExplicit] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const username = String(data.get('username') ?? '').trim();
    const password = String(data.get('password') ?? '');
    if (!username || username.length > 128 || /[\x00-\x1f\x7f]/.test(username)) {
      setError('Enter a username of 1–128 characters without control characters.');
      return;
    }
    if (password.length < 12 || new TextEncoder().encode(password).length > 72) {
      setError('Use at least 12 characters and at most 72 UTF-8 bytes for the password.');
      return;
    }
    setSaving(true);
    setError('');
    form.querySelector<HTMLInputElement>('input[type=password]')!.value = '';
    try {
      await api.createOwnerUser(username, password, data.has('allowExplicit'));
      onCreated(username);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 409
        ? 'That username is taken. Choose another username and re-enter the password.'
        : 'Could not confirm account creation. Refresh the user list before trying again.');
      setSaving(false);
    }
  }
  return (
    <form id="add-user" onSubmit={submit} autoComplete="off"
      className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-sm">
      <h3 className="font-semibold">New user</h3>
      <div className="grid gap-3 lg:grid-cols-2">
        <label className="space-y-1">
          <span>Username</span>
          <input name="username" className={field} autoComplete="off" required maxLength={128} disabled={saving} />
        </label>
        <label className="space-y-1">
          <span>New password</span>
          <input name="password" type="password" className={field} autoComplete="new-password"
            required minLength={12} maxLength={72} aria-describedby="password-length" disabled={saving} />
          <span id="password-length" className={secondary}>At least 12 characters, up to 72 UTF-8 bytes.</span>
        </label>
      </div>
      <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" name="allowExplicit" checked={allowExplicit} onChange={e => setAllowExplicit(e.target.checked)} disabled={saving}
          className="size-4 accent-[var(--accent)]" />
        Allow explicit content
      </label>
      <p id="new-listener-access" className="rounded-lg bg-[var(--bg-surface-elevated)] p-3 text-sm">
        This listener will have access only to the selected audiobook library.{' '}
        <strong>{allowExplicit ? 'Explicit content allowed.' : 'Explicit content restricted.'}</strong>
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button className={action + ' brand-action'} type="submit" aria-describedby="new-listener-access" disabled={saving}>
          {saving ? 'Creating…' : 'Create user'}
        </button>
        <button type="button" className={action} onClick={onClose} disabled={saving}>Cancel</button>
      </div>
    </form>
  );
}

export function UserRow({ user, busy, saving, onToggle, children }: {
  children?: ReactNode;
  user: OwnerUser;
  busy: boolean;
  saving: boolean;
  onToggle: () => void;
}) {
  const historyId = useId();
  const [expanded, setExpanded] = useState(false);
  const books = user.books;
  return (
    <li className="min-w-0 px-4 py-4">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-3 lg:grid-cols-[minmax(0,1fr)_18rem_8rem]">
        <div className="min-w-0">
          <h3 className="break-words font-semibold">{user.username}
            {user.disabled && <span className="ml-2 text-xs font-normal text-[var(--text-secondary)]">Disabled</span>}
          </h3>
          <p className={secondary}>{user.lastSeen
            ? <>Last seen <Timestamp value={user.lastSeen} /></>
            : 'No recorded visits'}</p>
        </div>
        {user.historyUnavailable
          ? <p className={`col-span-2 row-start-2 lg:col-span-1 lg:col-start-2 lg:row-start-1 ${secondary}`}>Listening history unavailable. Refresh to try again.</p>
          : <dl className="col-span-2 row-start-2 grid grid-cols-3 gap-2 tabular-nums lg:col-span-1 lg:col-start-2 lg:row-start-1">
          {[
            ['Last 30 days', elapsed(user.seconds30d)],
            ['Total time', elapsed(user.seconds)],
            ['Books', user.bookCount.toLocaleString()],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className={secondary}>{label}</dt>
              <dd className="text-sm font-semibold">{value}</dd>
            </div>
          ))}
        </dl>}
        <button
          type="button" role="switch" aria-label={`Allow explicit content for ${user.username}`}
          aria-checked={user.allowExplicit} aria-busy={saving} disabled={busy || !user.canEditExplicit}
          onClick={onToggle}
          className="col-start-2 row-start-1 flex min-h-11 flex-col items-end gap-1 rounded cursor-pointer disabled:cursor-default lg:col-start-3"
        >
          <span className={secondary}>Explicit content</span>
          <span className="flex items-center gap-2 text-sm font-semibold">
            {saving ? 'Saving…' : user.allowExplicit ? 'Allowed' : 'Blocked'}
            {user.canEditExplicit && (
              <span aria-hidden="true" className={`flex h-5 w-9 rounded-full p-0.5 ${user.allowExplicit
                ? 'justify-end bg-[var(--accent)]' : 'bg-[var(--text-secondary)]'}`}>
                <span className={`w-4 rounded-full ${user.allowExplicit ? 'bg-[var(--accent-contrast)]' : 'bg-[var(--bg-app)]'}`} />
              </span>
            )}
          </span>
          {!user.canEditExplicit && <span className={secondary}>Read only</span>}
        </button>
      </div>
      {user.historyUnavailable ? null : books.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--text-secondary)]">No listening history yet.</p>
      ) : (
        <>
          <button type="button" aria-expanded={expanded} aria-controls={historyId}
            aria-label={`Listening history for ${user.username}`} onClick={() => setExpanded(!expanded)}
            className="mt-1 flex min-h-11 w-full cursor-pointer items-center gap-2 rounded text-left text-sm">
            <Headphones size={16} aria-hidden="true" className="shrink-0 text-[var(--accent)]" />
            {expanded
              ? <span>{books.length < user.bookCount ? `Recent books (${books.length} of ${user.bookCount})` : 'Listening history'}</span>
              : <><span className="shrink-0 text-[var(--text-secondary)]">Last played</span>
                <span className="truncate font-medium">{books[0].title}</span></>}
            <ChevronDown size={16} aria-hidden="true" className={`ml-auto shrink-0 ${expanded ? 'rotate-180' : ''}`} />
          </button>
          <div id={historyId} hidden={!expanded}>
            {expanded && (
              <ul aria-label={`Books played by ${user.username}`}
                className="divide-y divide-[var(--border-subtle)] rounded-lg bg-[var(--bg-app)] px-3 text-sm">
                {books.map(book => (
                  <li key={book.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 py-2">
                    <div className="break-words">
                      <p className="font-medium">{book.title}</p>
                      {book.author && <p className={secondary}>{book.author}</p>}
                    </div>
                    <div className="text-right tabular-nums">{elapsed(book.seconds)}</div>
                    {book.lastPlayed != null && <p className={`col-span-2 mt-1 ${secondary}`}>Last played <Timestamp value={book.lastPlayed} /></p>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      {children}
    </li>
  );
}

export function useOwnerUsers(enabled = true) {
  const [overview, setOverview] = useState<Awaited<ReturnType<typeof api.ownerUsers>>>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(enabled);
  const [saving, setSaving] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api.ownerUsers(controller.signal).then(result => {
      if (!controller.signal.aborted) setOverview(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Could not load users. Refresh to try again.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [enabled, revision]);

  async function toggle(user: OwnerUser) {
    if (saving || loading || !user.canEditExplicit) return;
    setNotice('');
    setSaving(user.id);
    try {
      const { allowExplicit } = await api.setUserExplicit(user.id, !user.allowExplicit);
      if (allowExplicit !== !user.allowExplicit) throw new Error('Unconfirmed permission change');
      setOverview(current => current && {
        ...current,
        users: current.users.map(row => row.id === user.id ? { ...row, allowExplicit } : row),
      });
      setNotice(`Explicit content ${allowExplicit ? 'allowed' : 'blocked'} for ${user.username}.`);
    } catch {
      setError(`Could not confirm the change for ${user.username}. Refresh to check the current setting.`);
    } finally {
      setSaving(undefined);
    }
  }

  function refresh(message = '') {
    setNotice(message);
    setRevision(value => value + 1);
  }

  const messages = (
    <>
      {loading && <p role="status">{overview ? 'Refreshing users…' : 'Loading users…'}</p>}
      {error && <p role="alert" className="break-words text-sm">{error}</p>}
      {notice && <p role="status" className="break-words text-sm">{notice}</p>}
    </>
  );
  return { overview, loading, saving, error, toggle, refresh, messages };
}

export function OwnerUsers() {
  const [adding, setAdding] = useState(false);
  const { overview, loading, saving, error, toggle, refresh, messages } = useOwnerUsers();
  return (
    <section id="users" aria-labelledby="owner-users" className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="owner-users" className="listening-title mr-auto text-2xl">Users</h2>
        <button type="button" disabled={loading || !!saving || adding} className={action}
          onClick={() => refresh()}>
          <RefreshCw size={15} aria-hidden="true" /><span className="sr-only sm:not-sr-only">Refresh</span>
        </button>
        {overview?.canCreate && (
          <button type="button" aria-expanded={adding} aria-controls={adding ? 'add-user' : undefined}
            disabled={loading || !!saving || !!error || adding} className={action}
            onClick={() => setAdding(true)}>
            <UserPlus size={16} aria-hidden="true" />Add user
          </button>
        )}
      </div>
      {adding && <AddUser onClose={() => setAdding(false)} onCreated={name => {
        setAdding(false);
        refresh(`Created ${name}.`);
      }} />}
      {messages}
      {overview && (
        <>
          <p className="max-w-prose text-sm text-[var(--text-secondary)]">
            New AudioStream users can access explicit content by default. Existing accounts keep their settings.
            {overview.source !== 'audiostream' && ' Changes apply across all libraries on the user’s Audiobookshelf account.'}
          </p>
          {overview.users.length ? (
            <ul aria-label="User listening and access" className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              {overview.users.map(user => (
                <UserRow key={user.id} user={user} busy={loading || !!saving || !!error || adding}
                  saving={saving === user.id} onToggle={() => void toggle(user)} />
              ))}
            </ul>
          ) : <p>No users yet.</p>}
        </>
      )}
    </section>
  );
}
