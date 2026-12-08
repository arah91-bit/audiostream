import { useEffect, useState, type FormEvent } from 'react';
import { rankedAudioFormats, qualityRuleIds, type QualityProfile, type QualityProfiles, type QualityRuleId } from '@audiostream/shared';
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
  const [newLanguage,setNewLanguage] = useState('');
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

  const [assignments, setAssignments] = useState<Awaited<ReturnType<typeof api.assignedProfiles>>>();
  async function showAssignments() {
    try { setAssignments(await api.assignedProfiles()); }
    catch { setError('Could not load assigned profiles.'); }
  }

  function duplicate() {
    if (!draft || !selected) return;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join('');
    const names = new Set(draft.profiles.map(profile => profile.name.toLowerCase()));
    let number = 1;
    let name: string;
    do { name = selected.name.slice(0, 64) + ' copy ' + number++; } while (names.has(name.toLowerCase()));
    setDraft({ ...draft, profiles: [...draft.profiles, { ...selected, id, name }] });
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
              <button type="button" className={fieldClass} disabled={draft.profiles.length >= 50} onClick={duplicate}>Duplicate profile</button>
              <button type="button" className={fieldClass} disabled={editingId === draft.activeProfileId} onClick={() => {
                setDraft({ ...draft, profiles: draft.profiles.filter(profile => profile.id !== editingId) });
                setEditingId(draft.activeProfileId); setNotice('');
              }}>Remove inactive profile</button>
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
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={Boolean(selected.preferUnabridged)}
                onChange={event => editProfile({ preferUnabridged: event.target.checked })} />
              Prefer unabridged narration
            </label>
            <fieldset className="grid gap-3 rounded border border-[var(--border-subtle)] p-4 sm:grid-cols-2">
              <legend className="px-2 font-semibold">Recording preferences</legend>
              <label className="grid">Narration language code
                <input className={fieldClass} placeholder="en" maxLength={80} value={selected.preferredLanguage ?? ''}
                  onChange={e => editProfile({preferredLanguage:e.target.value})}/></label>
              <label className="grid">Fallback language code
                <input className={fieldClass} pattern="[a-z]{2,3}" value={selected.fallbackLanguage ?? 'en'}
                  onChange={e => editProfile({fallbackLanguage:e.target.value.toLowerCase()})}/></label>
              <label><input type="checkbox" checked={selected.inferTitleLanguage !== false}
                onChange={e => editProfile({inferTitleLanguage:e.target.checked})}/> Infer language from the title</label>
              <label><input type="checkbox" checked={Boolean(selected.languageRanks)}
                onChange={e => editProfile({languageRanks:e.target.checked ? {[selected.fallbackLanguage ?? 'en']:25} : undefined})}/> Restrict narration languages</label>
              {selected.languageRanks && <div className="space-y-2 sm:col-span-2">
                {Object.entries(selected.languageRanks).map(([code,rank]) => <div key={code} className="flex gap-3">
                  <label>{code.toUpperCase()} priority <input type="number" min={1} max={50} required value={rank}
                    onChange={e => editProfile({languageRanks:{...selected.languageRanks,[code]:e.target.valueAsNumber || 0}})}/></label>
                  <button type="button" disabled={code === (selected.fallbackLanguage ?? 'en')} onClick={() => {
                    const next = {...selected.languageRanks}; delete next[code]; editProfile({languageRanks:next});
                  }}>Remove</button>
                </div>)}
                <label>Add language <input className={fieldClass} placeholder="e.g. es" value={newLanguage} maxLength={3} onChange={e => setNewLanguage(e.target.value.toLowerCase())}/></label>
                <button type="button" disabled={!/^[a-z]{2,3}$/.test(newLanguage) || Object.hasOwn(selected.languageRanks,newLanguage)}
                  onClick={() => {editProfile({languageRanks:{...selected.languageRanks,[newLanguage]:25}});setNewLanguage('');}}>Add language</button>
              </div>}
              <label className="grid">Preferred narrator
                <input className={fieldClass} placeholder="Narrator name" maxLength={160} value={selected.preferredNarrator ?? ''}
                  onChange={e => editProfile({preferredNarrator:e.target.value})}/></label>
              <label className="grid">Production style
                <select className={fieldClass} value={selected.productionPreference ?? 'either'} onChange={e =>
                  editProfile({productionPreference:e.target.value as QualityProfile['productionPreference']})}>
                  <option value="either">Use ordered rules</option><option value="standard">Prefer standard narration</option>
                  <option value="dramatized">Prefer dramatized or full cast</option></select></label>
              <label className="grid">Preferred minimum bitrate (kbps)
                <input className={fieldClass} type="number" min="0" max="2000" placeholder="Any" value={selected.preferredBitrateKbps || ''}
                  onChange={e => editProfile({preferredBitrateKbps:e.target.valueAsNumber || 0})}/></label>
              <p className="text-sm sm:col-span-2">Matches rank first in this order: language, narrator, production, bitrate threshold, unabridged, then format. Other recordings remain eligible.</p>
            </fieldset>
            <details open><summary>Audio format priorities</summary>
              <p className="my-2 text-sm">Lower numbers rank first. Equal numbers use the ordered rules below.</p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{rankedAudioFormats.map(format =>
                <label className="grid text-sm" key={format}>{format.toUpperCase()}
                  <input className={fieldClass} type="number" required min={1} max={50}
                    value={selected.formatPriorities?.[format] ?? 25}
                    onChange={event => editProfile({ formatPriorities: { ...selected.formatPriorities, [format]: event.target.valueAsNumber || 0 } })} />
                </label>)}</div>
            </details>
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
      <button type="button" className={fieldClass} onClick={() => void showAssignments()}>View recording assignments</button>
      {assignments?.length === 0 && <p>No recordings have an assigned profile yet.</p>}
      {assignments?.map(item => <details key={item.id}>
        <summary>{item.title} · {item.profile.name} · {new Date(item.assignedAt).toLocaleDateString()}</summary>
        {item.language && <p>Narration language · {item.language}</p>}
        <pre className="overflow-auto">{JSON.stringify(item.profile, null, 2)}</pre>
        <button className={fieldClass} disabled={!selected || saving} onClick={async () => {
          if (!selected || !window.confirm('Apply the saved version of ' + selected.name + ' to ' + item.title + '?')) return;
          try { await api.assignProfile(item.id, selected.id); await showAssignments(); }
          catch { setError('Could not apply the saved profile. Save your profile edits first.'); }
        }}>Apply saved {selected?.name} profile</button>
      </details>)}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {error && <p role="alert" className="break-words text-sm">{error}</p>}
    </section>
  );
}
