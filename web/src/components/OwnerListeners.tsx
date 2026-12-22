import { useEffect, useState, type FormEvent } from 'react';
import { api, type LibraryReport, type OwnerAccount } from '../api';
import { useOwnerUsers, UserRow } from './OwnerUsers';

const buttonStyle = 'min-h-11 rounded-lg border border-[var(--border-subtle)] px-4 text-sm font-semibold disabled:opacity-60';
const muted = 'text-sm text-[var(--text-secondary)]';

export function OwnerListeners({ standalone, onPending }: { standalone: boolean; onPending?: (count:number) => void }) {
  const users = useOwnerUsers(standalone);
  const byId = new Map(users.overview?.users.map(user => [user.id, user]));
  const [accounts, setAccounts] = useState<OwnerAccount[]>();
  useEffect(() => { onPending?.(accounts?.filter(a => a.status === 'pending').length ?? 0); }, [accounts, onPending]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const updating = busy || !!users.saving;
  const [name, setName] = useState('');
  const [issued, setIssued] = useState<{ username: string; code: string }>();
  const [selected, setSelected] = useState<OwnerAccount>();

  async function refresh(signal?: AbortSignal) {
    try {
      const result = await api.ownerAccounts(signal);
      if (!signal?.aborted) setAccounts(result.accounts);
    } catch {
      if (!signal?.aborted) setError('Could not load listener accounts. Refresh the list to try again.');
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!issued) return;
    const timeout = window.setTimeout(() => setIssued(undefined), 600_000);
    return () => clearTimeout(timeout);
  }, [issued]);

  async function issueCode(account?: OwnerAccount) {
    setBusy(true);
    setError('');
    setIssued(undefined);
    try {
      const username = account ? account.username : name.trim();
      const result = account ? await api.issueRecoveryCode(account.id) : await api.createAccount(username);
      setIssued({ username, code: result.code });
      setSelected(undefined);
      setName('');
      users.refresh();
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not issue a code.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="users" aria-labelledby="listener-accounts" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="listening-title text-2xl" id="listener-accounts">{standalone ? 'Users' : 'Listener accounts'}</h2>
        <button type="button" disabled={updating} className={buttonStyle} onClick={() => {
          if (standalone) users.refresh();
          setError('');
          setBusy(true);
          void refresh().finally(() => setBusy(false));
        }}>Refresh list</button>
      </div>
      {standalone && <p className={muted}>New AudioStream users can access explicit content by default. Existing accounts keep their settings.</p>}
      {standalone ? (
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void issueCode();
        }}>
          <label className="flex-1 basis-56 text-sm font-semibold">
            New username
            <input type="text" required maxLength={128} autoComplete="off" autoCapitalize="none" value={name}
              disabled={updating || Boolean(selected)} onChange={event => setName(event.currentTarget.value)}
              className="mt-1 min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3" />
          </label>
          <button type="submit" disabled={updating || Boolean(selected) || !name.trim()}
            className="min-h-11 rounded-lg brand-action px-4 text-sm font-semibold disabled:opacity-60">
            Create account
          </button>
        </form>
      ) : (
        <p className={muted}>Ask pending listeners to confirm their password on Home before the switch. After the switch, they can request a one-time code to finish setup.</p>
      )}
      {standalone && (
        <>
          {users.messages}
        </>
      )}
      {issued && (
        <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <p role="status">One-time code for <strong>{issued.username}</strong></p>
          <code className="block select-all break-all text-lg">{issued.code}</code>
          <p className={muted}>Share privately. This code expires in 10 minutes. The listener can use it on the sign-in screen to set a password.</p>
          <button type="button" className={buttonStyle} onClick={() => setIssued(undefined)}>Hide code</button>
        </div>
      )}
      {error && <p className="text-sm" role="alert">{error}</p>}
      {accounts?.length === 0 && (
        <p className={muted}>{standalone ? 'Create your first listener to sign in to the player.' : 'No listener accounts imported yet.'}</p>
      )}
      {accounts && accounts.length > 0 && (
        <>
          <p className={muted}>{accounts.length} total · {accounts.filter(a => a.status === 'pending').length} pending</p>
          <ul aria-label="Listener accounts" className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {[...accounts].sort((a,b) => Number(b.status === 'pending') - Number(a.status === 'pending')).map(account => {
              const user = byId.get(account.id);
              const recovery = standalone && account.status !== 'disabled' && !account.admin && (
                selected?.id === account.id ? (
                  <div className="w-full space-y-2">
                    <p className={muted}>Verify the listener’s identity before issuing a code. This replaces any previous code for {account.username}.</p>
                    <button type="button" disabled={updating} className={buttonStyle} onClick={() => void issueCode(account)}>Issue code</button>
                    <button type="button" disabled={updating} className="ml-4 text-sm" onClick={() => setSelected(undefined)}>Cancel</button>
                  </div>
                ) : (
                  <button type="button" disabled={updating || Boolean(selected)} className={buttonStyle}
                    aria-label={`Reset password for ${account.username}`} onClick={() => { setIssued(undefined); setSelected(account); }}>
                    Reset password
                  </button>
                )
              );
              const status = account.status === 'pending' ? 'Pending setup' :
                account.status === 'disabled' ? 'Disabled' : standalone ? 'Active' : 'Login ready';
              if (user) {
                return (
                  <UserRow key={account.id} user={user} saving={users.saving === user.id}
                    busy={busy || users.loading || !!users.saving || !!users.error}
                    onToggle={() => void users.toggle(user)}>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      {account.status !== 'disabled' && <p className={muted}>{status}</p>}
                      {recovery}
                    </div>
                  </UserRow>
                );
              }
              return (
                <li key={account.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                  <div className="min-w-0">
                    <strong className="break-all">{account.username}</strong>
                    <p className={muted}>{status}</p>
                  </div>
                  {recovery}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

export function OwnerLibrary({onIssues}: {onIssues?: (count:number) => void} = {}) {
  const [report, setReport] = useState<LibraryReport>();
  useEffect(() => { onIssues?.(report?.issues.length ?? 0); }, [onIssues, report]);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api.ownerLibrary(controller.signal).then(setReport).catch(() => {
      if (!controller.signal.aborted) setError('Could not load the library report.');
    });
    return () => controller.abort();
  }, []);

  async function scan() {
    setScanning(true);
    setError('');
    try {
      setReport(await api.scanLibrary());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not scan the library.');
    } finally {
      setScanning(false);
    }
  }

  return (
    <section aria-labelledby="local-library" className="space-y-3">
      <h2 id="local-library" className="listening-title text-2xl">Local audiobooks</h2>
      {report && (
        <>
          <p className={muted}>AudioStream reads the mounted folder <code className="break-all">{report.path}</code>. Scan after adding files.</p>
          <p role="status">{report.itemCount} {report.itemCount === 1 ? 'audiobook' : 'audiobooks'} in the library</p>
          {report.issues.length > 0 && (
            <details id="scan-issues" className="rounded-xl border border-[var(--border-subtle)] p-3 text-sm">
              <summary className="cursor-pointer font-semibold">Scan issues ({report.issues.length})</summary>
              <ul className="mt-2 list-inside list-disc break-words">
                {report.issues.map((message, index) => <li key={index}>{message}</li>)}
              </ul>
            </details>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={scanning || (!report && !error)} className={buttonStyle} onClick={() => void scan()}>
        {scanning ? 'Scanning…' : 'Scan library'}
      </button>
    </section>
  );
}
