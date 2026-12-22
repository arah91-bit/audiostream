import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { passageSections } from '@audiostream/shared';
import { AbsClient } from './clients/abs.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/sqlite.js';
import { ebookLimit, validateEbook } from './services/ebook-files.js';
import { recordingRevision, type PassageAnchor } from './services/passage-map.js';

const [itemId, filePath, mapPath] = process.argv.slice(2);
if (!itemId || !filePath) throw new Error('Usage: node server/dist/ebook-attach-cli.js <Audiobookshelf item ID> <ebook path> [passage map JSON]');

const { dbPath } = loadConfig();
const directory = dirname(resolve(dbPath));
const [config, secrets] = await Promise.all(['config.json', 'secrets.json'].map(async (name) =>
  JSON.parse(await readFile(join(directory, name), 'utf8'))));
if (!config.absUrl || !secrets.absApiKey) throw new Error('Verify Audiobookshelf in the owner dashboard first.');
const abs = new AbsClient(config.absUrl, config.absLibraryId);
const manifest = await abs.getAudioManifest(secrets.absApiKey, itemId, AbortSignal.timeout(8000));
if (manifest.libraryId !== config.absLibraryId) throw new Error('The recording must belong to the selected audiobook library.');
if ((await stat(filePath)).size > ebookLimit) throw new Error('The ebook exceeds the import limit.');
const file = await validateEbook(await readFile(filePath));

interface Seed {
  duration: number;
  revision: string;
  chapterStarts: number[];
  anchors: PassageAnchor[];
}
let seed: Seed | undefined;
if (mapPath) {
  seed = JSON.parse(await readFile(mapPath, 'utf8')) as Seed;
  const last = passageSections(file.chapters).at(-1)?.paragraphs.at(-1);
  const lastWord = last ? last.start + last.words.length - 1 : 0;
  if (seed.revision !== file.revision || Math.abs(seed.duration - manifest.session.duration) > .1 ||
      seed.chapterStarts.length !== manifest.session.chapters.length ||
      seed.chapterStarts.some((start, i) => Math.abs(start - manifest.session.chapters[i].start) > .1)) {
    throw new Error('The passage map describes another ebook or recording.');
  }
  if (!Array.isArray(seed.anchors) || seed.anchors.length > 10_000 || seed.anchors.some((anchor, i, list) =>
    !Number.isFinite(anchor.time) || !Number.isSafeInteger(anchor.word) ||
    anchor.time <= (list[i - 1]?.time ?? 0) || anchor.word <= (list[i - 1]?.word ?? 0) ||
    anchor.word >= lastWord || anchor.time >= manifest.session.duration)) {
    throw new Error('The passage map must have increasing points within the paired book.');
  }
}

const db = openDatabase(dbPath);
try {
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT OR IGNORE INTO ebook_assets VALUES (?, ?, ?, ?)')
    .run(file.revision, file.format, file.bytes, JSON.stringify(file.chapters));
  db.prepare(`INSERT INTO attached_ebooks (item_id, revision) VALUES (?, ?)
    ON CONFLICT(item_id) DO UPDATE SET revision = excluded.revision`).run(itemId, file.revision);
  db.prepare(`UPDATE ebook_imports SET revision = ?
    WHERE book_id = ? AND attached_item_id = ? AND source = 'Owner attachment'`).run(file.revision, `attached::${itemId}`, itemId);
  if (seed?.anchors.length) db.prepare(`INSERT OR REPLACE INTO passage_maps VALUES (?, ?, ?, ?)`)
    .run(itemId, file.revision, recordingRevision(manifest.session, manifest.trackSizes), JSON.stringify(seed.anchors));
  db.exec('COMMIT');
  console.log(`Attached ${file.format.toUpperCase()} to ${manifest.session.title} with ${seed?.anchors.length ?? 0} verified map points.`);
} finally {
  db.close();
}
