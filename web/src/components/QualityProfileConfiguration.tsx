import { useEffect, useState, type FormEvent } from 'react';
import { qualityRuleIds, type QualityProfile, type QualityProfiles, type QualityRuleId } from '@audiostream/shared';
import { api } from '../api';

const ruleNames: Record<QualityRuleId, string> = {
  graphicAudio: 'GraphicAudio',
  newest: 'Newest edition release date',
  bitrate: 'Highest bitrate',
  m4b: 'M4B over MP3',
};

const fieldClass = 'min-h-11 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';

export function QualityProfileConfiguration() {
  const [draft, setDraft] = useState<QualityProfiles>();
  const [editingId, setEditingId] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api.ownerQualityProfiles(controller.signal).then((profiles) => {
      setDraft(profiles);
      setEditingId(profiles.activeProfileId);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Quality profiles could not be loaded.');
    });
    return () => controller.abort();
  }, []);

  const selected = draft?.profiles.find(({ id }) => id === editingId);

  function editProfile(patch: Partial<QualityProfile>) {
    setDraft((current) => current && ({
      ...current,
      profiles: current.profiles.map((profile) => profile.id === editingId ? { ...profile, ...patch } : profile),
    }));
    setNotice('');
  }

  function addProfile() {
    if (!draft) return;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (word) => word.toString(16).padStart(8, '0')).join('');
    const names = new Set(draft.profiles.map(({ name }) => name.toLowerCase()));
    let number = draft.profiles.length + 1;
    while (names.has(`profile ${number}`)) number++;
    const profile: QualityProfile = {
      id,
      name: `Profile ${number}`,
      preferInstantPlayback: true,
      rules: qualityRuleIds.map((id) => ({ id, enabled: true })),
    };
    setDraft({ ...draft, profiles: [...draft.profiles, profile] });
    setEditingId(id);
    setNotice('');
  }

  function moveRule(index: number, direction: -1 | 1) {
    if (!selected) return;
    const rules = [...selected.rules];
    const other = index + direction;
    [rules[index], rules[other]] = [rules[other], rules[index]];
    editProfile({ rules });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      setDraft(await api.updateOwnerQualityProfiles(draft));
      setNotice('Quality profiles saved.');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Quality profiles could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="quality-profiles" className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
      <h2 id="quality-profiles" className="listening-title text-2xl">Quality profiles</h2>
      {draft && selected && (
        <form onSubmit={save}>
          <fieldset disabled={saving} className="space-y-4">
            <div className="flex flex-wrap gap-3">
              <label className="grid gap-1 text-sm">
                Active profile
                <select className={fieldClass} value={draft.activeProfileId} onChange={(event) => {
                  setDraft({ ...draft, activeProfileId: event.currentTarget.value });
                  setNotice('');
                }}>
                  {draft.profiles.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-sm">
                Edit profile
                <select className={fieldClass} value={editingId} onChange={(event) => setEditingId(event.currentTarget.value)}>
                  {draft.profiles.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
              <button type="button" className={`${fieldClass} self-end`} disabled={draft.profiles.length >= 50} onClick={addProfile}>New profile</button>
            </div>
            <label className="grid max-w-sm gap-1 text-sm">
              Profile name
              <input className={fieldClass} required maxLength={80} value={selected.name}
                onChange={(event) => editProfile({ name: event.currentTarget.value })} />
            </label>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={selected.preferInstantPlayback}
                onChange={(event) => editProfile({ preferInstantPlayback: event.currentTarget.checked })} />
              Prefer instant playback
            </label>
            <div className="space-y-2">
              <h3 className="text-sm font-semibold">Rules in priority order</h3>
              <ol className="max-w-lg space-y-1">
                {selected.rules.map((rule, index) => (
                  <li key={rule.id} className="flex items-center justify-between gap-2">
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input type="checkbox" checked={rule.enabled} onChange={(event) => {
                        const enabled = event.currentTarget.checked;
                        editProfile({ rules: selected.rules.map((current) => current.id === rule.id ? { ...current, enabled } : current) });
                      }} />
                      {ruleNames[rule.id]}
                    </label>
                    <div className="flex gap-1">
                      <button type="button" className={`${fieldClass} disabled:opacity-40`} disabled={index === 0}
                        aria-label={`Move ${ruleNames[rule.id]} up`} onClick={() => moveRule(index, -1)}>↑</button>
                      <button type="button" className={`${fieldClass} disabled:opacity-40`} disabled={index === selected.rules.length - 1}
                        aria-label={`Move ${ruleNames[rule.id]} down`} onClick={() => moveRule(index, 1)}>↓</button>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
            <button type="submit" className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)]">
              {saving ? 'Saving…' : 'Save quality profiles'}
            </button>
          </fieldset>
        </form>
      )}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {error && <p role="alert" className="break-words text-sm">{error}</p>}
    </section>
  );
}
