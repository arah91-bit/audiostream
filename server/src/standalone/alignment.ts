import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { passageSections, type PassageAlignment, type PassageCue } from '@audiostream/shared';
import { serve, type MediaFile } from './media-files.js';

async function audioHash(db: DatabaseSync, file: MediaFile) {
  const stored = db.prepare('SELECT digest FROM local_audio_digests WHERE revision=?').get(file.revision);
  if (stored) return stored.digest;

  const response = await serve(file);
  if (!response.ok || !response.body) throw new Error('Track changed during alignment');
  const hash = createHash('sha256');
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
  }
  const digest = hash.digest('hex');
  db.prepare('INSERT OR IGNORE INTO local_audio_digests VALUES (?,?)').run(file.revision, digest);
  return digest;
}

/** Only expose ordered, non-overlapping spans bound to the exact media bytes.
 * Audio-only imports may have no EPUB yet. Check the text bounds when attached. */
export async function loadAlignment(db: DatabaseSync, file: MediaFile, itemId: string,
  duration: number, tracks: MediaFile[]) {
  if (file.size > 24 * 1024 * 1024) throw new Error('Alignment is too large');
  const data = await (await serve(file)).json();
  const { revision, audioSha256, cues } = data;
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
      !Array.isArray(audioSha256) || audioSha256.length !== tracks.length ||
      !Array.isArray(cues) || !cues.length || cues.length > 300_000) {
    throw new Error('Invalid alignment');
  }
  const verified: PassageCue[] = [];
  let previousEnd = 0;
  let previousWord = 0;
  for (const {word, endWord, start, end} of cues) {
    if (!Number.isSafeInteger(word) || !Number.isSafeInteger(endWord) || word < previousWord || endWord <= word ||
        !Number.isFinite(start) || !Number.isFinite(end) || start < previousEnd || end <= start || end > duration) {
      throw new Error('Invalid passage bounds');
    }
    previousEnd = end;
    previousWord = endWord;
    verified.push({ word, endWord, start, end });
  }
  for (const [i,track] of tracks.entries()) {
    if (audioSha256[i] !== await audioHash(db, track)) throw new Error('Mismatched recording');
  }
  const audioRevision = createHash('sha256').update(audioSha256.join('')).digest('hex');
  let alignment: PassageAlignment | undefined;
  function forEbook(ebook: string) {
    if (ebook !== revision) return;
    if (alignment) return alignment;
    const row = db.prepare("SELECT chapters_json FROM ebook_assets WHERE revision=? AND format='epub'").get(ebook);
    if (!row) return;
    const sections = passageSections(JSON.parse(String(row.chapters_json)));
    const words = sections.at(-1)?.paragraphs.at(-1);
    const total = words ? words.start + words.words.length : 0;
    if (previousWord > total) return;
    alignment = { itemId, duration, revision, audioRevision, words: total, cues: verified };
    return alignment;
  }
  return { audioRevision, forEbook };
}
