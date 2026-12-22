import { useEffect, useState, type FormEvent } from 'react';
import { Pencil, Plus, Trash2, Users } from 'lucide-react';
import { normalizeSeriesKey, type SeriesCharacterNote } from '@audiostream/shared';
import { api } from '../api';

interface SeriesCharacterGlossaryProps {
  seriesName: string;
  cachedNotes?: SeriesCharacterNote[];
  onNotesChanged?: (seriesName: string, notes: SeriesCharacterNote[]) => void;
  accentColor?: string;
}

/**
 * Shared per-series character glossary panel used in Series catalog views and Now Playing.
 */
export function SeriesCharacterGlossary({
  seriesName,
  cachedNotes,
  onNotesChanged,
  accentColor,
}: SeriesCharacterGlossaryProps) {
  const seriesKey = normalizeSeriesKey(seriesName);
  const [notes, setNotes] = useState<SeriesCharacterNote[]>(() =>
    (cachedNotes ?? []).filter((n) => n.seriesKey === seriesKey)
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState('');
  const [editNotes, setEditNotes] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .listSeriesNotes(seriesName)
      .then((res) => {
        if (cancelled) return;
        setNotes(res.notes);
        onNotesChanged?.(seriesName, res.notes);
      })
      .catch((err) => {
        if (cancelled) return;
        if (cachedNotes) {
          setNotes(cachedNotes.filter((n) => n.seriesKey === seriesKey));
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load character glossary');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [seriesName, seriesKey]);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.createSeriesNote({
        seriesName,
        name: trimmedName,
        role: role.trim(),
        notes: description.trim(),
      });
      const next = [res.note, ...notes];
      setNotes(next);
      onNotesChanged?.(seriesName, next);
      setName('');
      setRole('');
      setDescription('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add character');
    } finally {
      setSaving(false);
    }
  }

  function startEdit(note: SeriesCharacterNote) {
    setEditingId(note.id);
    setEditName(note.name);
    setEditRole(note.role);
    setEditNotes(note.notes);
  }

  async function handleSaveEdit(note: SeriesCharacterNote) {
    const trimmedName = editName.trim();
    if (!trimmedName || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.updateSeriesNote(note.id, {
        name: trimmedName,
        role: editRole.trim(),
        notes: editNotes.trim(),
      });
      const next = notes.map((entry) => (entry.id === note.id ? res.note : entry));
      setNotes(next);
      onNotesChanged?.(seriesName, next);
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update character');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(note: SeriesCharacterNote) {
    setError(null);
    try {
      await api.deleteSeriesNote(note.id);
      const next = notes.filter((entry) => entry.id !== note.id);
      setNotes(next);
      onNotesChanged?.(seriesName, next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete character');
    }
  }

  return (
    <section
      aria-label={`Character Glossary for ${seriesName}`}
      className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <Users className="w-4 h-4 text-[var(--accent)]" aria-hidden="true" />
          Character Glossary · {seriesName} ({notes.length})
        </h3>
      </div>

      <form onSubmit={handleAdd} className="space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Character name"
            aria-label="Character name"
            className="rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
          />
          <input
            type="text"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            placeholder="Role or affiliation (optional)"
            aria-label="Role or affiliation"
            className="rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
          />
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Notes to remember across books…"
            aria-label="Character notes"
            className="flex-1 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={saving || !name.trim()}
            style={
              accentColor
                ? { backgroundColor: accentColor, color: 'var(--accent-contrast)' }
                : undefined
            }
            className="rounded-xl bg-[var(--accent)] text-[var(--accent-contrast)] px-3.5 py-2 text-xs font-semibold inline-flex items-center gap-1 shrink-0 disabled:opacity-50 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Add character
          </button>
        </div>
      </form>

      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}

      {loading && notes.length === 0 ? (
        <p className="text-xs text-[var(--text-secondary)] text-center py-3">
          Loading characters…
        </p>
      ) : notes.length === 0 ? (
        <p className="text-xs text-[var(--text-secondary)] text-center py-3">
          No character notes for {seriesName} yet.
        </p>
      ) : (
        <div className="space-y-2">
          {notes.map((note) => (
            <div
              key={note.id}
              className="rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] p-3 space-y-2"
            >
              {editingId === note.id ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      aria-label={`Edit name for ${note.name}`}
                      className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-sm text-[var(--text-primary)]"
                    />
                    <input
                      type="text"
                      value={editRole}
                      onChange={(e) => setEditRole(e.target.value)}
                      aria-label={`Edit role for ${note.name}`}
                      placeholder="Role or affiliation"
                      className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-sm text-[var(--text-primary)]"
                    />
                  </div>
                  <input
                    type="text"
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    aria-label={`Edit notes for ${note.name}`}
                    className="w-full rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-sm text-[var(--text-primary)]"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSaveEdit(note)}
                      disabled={saving || !editName.trim()}
                      className="rounded-lg bg-[var(--accent)] text-[var(--accent-contrast)] px-3 py-1 text-xs font-semibold cursor-pointer disabled:opacity-50"
                    >
                      Save character
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-[var(--text-primary)]">
                        {note.name}
                      </span>
                      {note.role && (
                        <span className="rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                          {note.role}
                        </span>
                      )}
                    </div>
                    {note.notes && (
                      <p className="text-xs text-[var(--text-secondary)] mt-1 whitespace-pre-wrap">
                        {note.notes}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => startEdit(note)}
                      aria-label={`Edit ${note.name}`}
                      className="p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(note)}
                      aria-label={`Delete ${note.name}`}
                      className="p-1.5 text-[var(--text-secondary)] hover:text-red-400 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
