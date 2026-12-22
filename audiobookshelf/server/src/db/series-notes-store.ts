import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeSeriesKey, type SeriesCharacterNote } from '@audiostream/shared';

interface SeriesNoteRow {
  id: string;
  series_key: string;
  series_name: string;
  character_name: string;
  role: string;
  notes: string;
  created_at: number;
  updated_at: number;
}

function rowToNote(row: SeriesNoteRow): SeriesCharacterNote {
  return {
    id: row.id,
    seriesKey: row.series_key,
    seriesName: row.series_name,
    name: row.character_name,
    role: row.role,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Per-user shared series character glossary backed by SQLite.
 */
export class SeriesNotesStore {
  constructor(private readonly db: DatabaseSync) {}

  listAll(userId: string): SeriesCharacterNote[] {
    const rows = this.db
      .prepare(
        `SELECT id, series_key, series_name, character_name, role, notes, created_at, updated_at
         FROM series_character_notes
         WHERE user_id = ?
         ORDER BY updated_at DESC, created_at DESC`
      )
      .all(userId) as unknown as SeriesNoteRow[];
    return rows.map(rowToNote);
  }

  listBySeries(userId: string, seriesName: string): SeriesCharacterNote[] {
    const seriesKey = normalizeSeriesKey(seriesName);
    const rows = this.db
      .prepare(
        `SELECT id, series_key, series_name, character_name, role, notes, created_at, updated_at
         FROM series_character_notes
         WHERE user_id = ? AND series_key = ?
         ORDER BY updated_at DESC, created_at DESC`
      )
      .all(userId, seriesKey) as unknown as SeriesNoteRow[];
    return rows.map(rowToNote);
  }

  get(userId: string, id: string): SeriesCharacterNote | null {
    const row = this.db
      .prepare(
        `SELECT id, series_key, series_name, character_name, role, notes, created_at, updated_at
         FROM series_character_notes
         WHERE user_id = ? AND id = ?`
      )
      .get(userId, id) as unknown as SeriesNoteRow | undefined;
    return row ? rowToNote(row) : null;
  }

  create(
    userId: string,
    input: { seriesName: string; name: string; role?: string; notes: string },
    now = Date.now()
  ): SeriesCharacterNote {
    const id = randomUUID();
    const seriesName = input.seriesName.trim();
    const seriesKey = normalizeSeriesKey(seriesName);
    const name = input.name.trim();
    const role = (input.role ?? '').trim();
    const notes = input.notes.trim();

    this.db
      .prepare(
        `INSERT INTO series_character_notes (
           user_id, id, series_key, series_name, character_name, role, notes, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(userId, id, seriesKey, seriesName, name, role, notes, now, now);

    return {
      id,
      seriesKey,
      seriesName,
      name,
      role,
      notes,
      createdAt: now,
      updatedAt: now,
    };
  }

  update(
    userId: string,
    id: string,
    patch: { name?: string; role?: string; notes?: string },
    now = Date.now()
  ): SeriesCharacterNote | null {
    const existing = this.get(userId, id);
    if (!existing) return null;

    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextRole = patch.role !== undefined ? patch.role.trim() : existing.role;
    const nextNotes = patch.notes !== undefined ? patch.notes.trim() : existing.notes;

    this.db
      .prepare(
        `UPDATE series_character_notes
         SET character_name = ?, role = ?, notes = ?, updated_at = ?
         WHERE user_id = ? AND id = ?`
      )
      .run(nextName, nextRole, nextNotes, now, userId, id);

    return {
      ...existing,
      name: nextName,
      role: nextRole,
      notes: nextNotes,
      updatedAt: now,
    };
  }

  remove(userId: string, id: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM series_character_notes WHERE user_id = ? AND id = ?`)
      .run(userId, id);
    return Number(result.changes) > 0;
  }

  replaceAll(userId: string, notes: SeriesCharacterNote[]): SeriesCharacterNote[] {
    const deduped = new Map<string, SeriesCharacterNote>();
    for (const note of notes) {
      deduped.set(note.id, note);
    }
    this.db.prepare(`DELETE FROM series_character_notes WHERE user_id = ?`).run(userId);
    const insert = this.db.prepare(
      `INSERT INTO series_character_notes (
         user_id, id, series_key, series_name, character_name, role, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const note of deduped.values()) {
      const seriesName = note.seriesName.trim();
      const seriesKey = normalizeSeriesKey(seriesName);
      insert.run(
        userId,
        note.id,
        seriesKey,
        seriesName,
        note.name.trim(),
        (note.role ?? '').trim(),
        note.notes,
        note.createdAt,
        note.updatedAt
      );
    }
    return this.listAll(userId);
  }
}
