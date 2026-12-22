import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomInt, hash } from 'node:crypto';
import { AbsClient, mapAbsItem } from '../server/dist/clients/abs.js';
import { normalizeKey } from '../server/dist/services/grouping.js';
import { ebookFromManifest, normalizeEbookBook, speechEbookQuery, isAudioAdaptation } from '../server/dist/services/ebook-query.js';
import { ebookMatch } from '../server/dist/services/ebook-releases.js';
import { EbookIndexers } from '../server/dist/services/ebook-indexers.js';
import { searchEbookCatalog, ebookCatalogsFromEnvironment } from '../server/dist/services/ebook-sources.js';
import { readResponse, validateEbook } from '../server/dist/services/ebook-files.js';
import { recordingRevision, project, withAudioEndpoints } from '../server/dist/services/passage-map.js';
import { EbookImports } from '../server/dist/services/ebook-imports.js';
import { passageSections } from '@audiostream/shared';

const settings = Object.assign(
  ...['config', 'secrets'].map((f) => JSON.parse(fs.readFileSync('data/' + f + '.json'))),
);
const abs = new AbsClient(settings.absUrl, settings.absLibraryId);
const token = settings.absApiKey;
const me = await fetch(settings.absUrl + '/api/me', {
  headers: { Authorization: 'Bearer ' + token },
  redirect: 'error',
  signal: AbortSignal.timeout(8000),
});
if (!me.ok) throw Error('Audiobookshelf owner connection unavailable');
const { id: user } = await me.json();
if (!user) throw Error('Unknown owner');
const db = new DatabaseSync('data/audiostream.db');
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
const where = 'data/ebook-rounds';
fs.mkdirSync(where, { recursive: true, mode: 0o700 });
const json = (path) => JSON.parse(fs.readFileSync(where + '/' + path + '.json', 'utf8'));
const put = (path, obj) => {
  fs.writeFileSync(where + '/' + path + '.tmp', JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(where + '/' + path + '.tmp', where + '/' + path + '.json');
};
const exists = (path) => fs.existsSync(where + '/' + path + '.json');
const batchSize = 5;
const key = hash('sha256', JSON.stringify([settings.absLibraryId, user]));
if (!exists('order')) {
  const existing = new Set(
    db
      .prepare(
        "SELECT attached_item_id AS id FROM ebook_imports WHERE status='ready' AND user_id=? UNION SELECT item_id AS id FROM attached_ebooks",
      )
      .all(user)
      .map((x) => x.id),
  );
  const all = await abs.getLibraryItems(token, 500, AbortSignal.timeout(40000), true);
  const pool = all
    .filter((x) => !x.isMissing && !x.isInvalid && x.media?.duration > 0 && !existing.has(x.id))
    .map((x) => {
      const it = mapAbsItem(x);
      return { id: x.id, title: it.title, author: it.authorName, subtitle: it.subtitle };
    });
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const works = new Set();
  const order = pool.filter((x) => {
    const k = normalizeKey(x.title) + '/' + normalizeKey(x.author);
    if (works.has(k)) return false;
    works.add(k);
    return true;
  });
  put('order', { key, created: new Date().toISOString(), pool: pool.length, order });
  console.log('Eligible', pool.length, 'unique works', order.length);
}
const draw = json('order');
if (draw.key !== key) throw Error('Different library or account');
// Preserve the original random order and any completed rounds. The lecture
// exclusion applies before searching. Do not filter on provider availability.
if (!exists('lectures')) {
  const all = await abs.getLibraryItems(token, 500, AbortSignal.timeout(40000), true);
  const ids = all
    .filter((x) =>
      /modern scholar|teaching company|great courses/i.test(
        [x.path, x.media?.metadata?.publisher].join(' '),
      ),
    )
    .map((x) => x.id);
  put('lectures', { ids, cutoff: report().total });
}
const { ids, cutoff } = json('lectures');
const lectures = new Set(ids);
const order = draw.order.filter((x, i) => i < cutoff || !lectures.has(x.id));
function report() {
  let streak = 0,
    best = 0,
    completed = 0,
    total = 0,
    round = 0;
  while (exists('round-' + (round + 1))) {
    const rows = json('round-' + ++round);
    const interrupted = exists('interrupted-' + round);
    for (const r of rows) {
      total++;
      if (r.ok) completed++;
      streak = !interrupted && r.ok && r.sync === 'speech' && r.anchors >= 3 ? streak + 1 : 0;
      best = Math.max(best, streak);
    }
  }
  return { round, total, completed, best, streak };
}
const state = report();
// A worker restart in the middle of a round disqualifies it from the streak.
// Preserve all results, including the unfinished title, for diagnostics.
if (
  !process.argv.includes('--audit') &&
  !process.argv.includes('--draw') &&
  !process.argv.includes('--recover') &&
  order.slice(state.total, state.total + batchSize).some((_, i) => exists('item-' + (state.total + i + 1)))
) {
  put('interrupted-' + (state.round + 1), { time: new Date().toISOString() });
}
const batch = order.slice(state.total, state.total + batchSize);
console.log(state);
if (process.argv.includes('--draw')) {
  console.log(batch.map((x) => [x.title, x.author]));
  process.exit(0);
}
import { audioParts } from '../server/dist/services/ebook-parts.js';
import { checkRecording, findRecordingCompanions, saveVolumes, publishedVolumes } from '../server/dist/services/ebook-companions.js';
import { ensureEbookVolumes } from '../server/dist/db/sqlite.js';
if (!process.argv.includes('--audit')) ensureEbookVolumes(db);
import { loadConfig } from '../server/dist/config.js';
const config = loadConfig();
const imports = new EbookImports(db, abs, []);
const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);
const lanes = [Promise.resolve(), Promise.resolve()];
let lane = 0;
function serial(fn) {
  const index = lane++ % lanes.length;
  const task = lanes[index].then(fn);
  lanes[index] = task.catch(() => {});
  return task;
}
function createBook(x, m) {
  const { session: s } = m;
  const edition = {
    primaryAsin: m.asin ?? x.id,
    asins: m.asin ? [m.asin] : [],
    title: s.title,
    narrators: m.narrators,
    libraryItemId: x.id,
    language: m.language,
    minutes: s.duration / 60,
    coverUrl: s.coverUrl,
    partCount: 1,
    isGraphicAudio: /graphic\s*audio|dramati[sz]ed|full[- ]cast/i.test(
      [s.title, x.subtitle, m.path, ...(m.narrators ?? [])].join(' '),
    ),
    isUnabridged: true,
    isUsaRegion: false,
    releaseDate: null,
  };
  return {
    id: 'abs::' + x.id,
    title: s.title,
    subtitle: x.subtitle,
    authors: s.authors ?? [x.author],
    series: s.series ?? [],
    defaultEdition: edition,
    editions: [edition],
    libraryItemId: x.id,
    inLibrary: true,
    summary: null,
    coverUrl: s.coverUrl,
  };
}
async function attach(book, manifest, file, source, anchors) {
  const id = book.libraryItemId;
  const audio = recordingRevision(manifest.session, manifest.trackSizes);
  const fresh = await abs.getAudioManifest(token, id, AbortSignal.timeout(15000));
  if (
    fresh.id !== id ||
    recordingRevision(fresh.session, fresh.trackSizes) !== audio ||
    fresh.libraryId !== settings.absLibraryId
  )
    throw Error('recording changed');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT OR IGNORE INTO ebook_assets VALUES(?,?,?,?)').run(
      file.revision,
      file.format,
      file.bytes,
      JSON.stringify(file.chapters),
    );
    const update = db
      .prepare(
        `INSERT INTO ebook_imports(user_id,book_id,book_json,edition_json,status,source,revision,attached_item_id,updated_at)
    VALUES (?,?,?,?,'ready',?,?,?,?) ON CONFLICT(user_id,book_id) DO UPDATE SET status='ready',source=excluded.source,
    book_json=excluded.book_json,edition_json=excluded.edition_json,revision=excluded.revision,attached_item_id=excluded.attached_item_id,updated_at=excluded.updated_at
    WHERE status NOT IN ('ready','searching')`,
      )
      .run(
        user,
        book.id,
        JSON.stringify(book),
        JSON.stringify(book.defaultEdition),
        source,
        file.revision,
        id,
        Date.now(),
      );
    if (update.changes !== 1) throw Error('existing import');
    if (anchors.length)
      db.prepare('INSERT OR IGNORE INTO passage_maps VALUES(?,?,?,?)').run(
        id,
        file.revision,
        audio,
        JSON.stringify(anchors),
      );
    const stored = JSON.parse(
      db
        .prepare(
          'SELECT anchors_json FROM passage_maps WHERE item_id=? AND ebook_revision=? AND audio_revision=?',
        )
        .get(id, file.revision, audio)?.anchors_json ?? '[]',
    );
    const pair = imports.passagePair(user, book.id);
    const asset = imports.asset(user, book.id);
    if (
      pair?.itemId !== id ||
      pair.revision !== file.revision ||
      hash('sha256', asset.bytes) !== file.revision
    )
      throw Error('invalid pairing');
    const sections = passageSections(imports.chapters(user, book.id));
    const last = sections.at(-1)?.paragraphs.at(-1);
    if (!last || (anchors.length && !stored.length)) throw Error('no reader sections');
    const points = withAudioEndpoints(
      stored,
      manifest.session.duration,
      last.start + last.words.length - 1,
    );
    for (const { time, word } of anchors) {
      if (
        Math.abs((project(points, time, 'time') ?? Infinity) - word) > 1 ||
        Math.abs((project(points, word, 'word') ?? Infinity) - time) > 1
      )
        throw Error('map verification failed');
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
function incomplete(row) {
  return row?.ok && row.volumes?.length > 0 && row.volumes.length < row.total;
}
async function attempt(x, index, recover = false) {
  const name = (recover ? 'recovery-' : 'item-') + index;
  const previous = exists(name) ? json(name) : recover && exists('item-' + index) ? json('item-' + index) : undefined;
  const events = [];
  const report = (event, detail) => {
    events.push([event, detail]);
    log(index, event, detail);
  };
  const entry = {
    index,
    id: x.id,
    title: x.title,
    author: x.author,
    events,
    started: new Date().toISOString(),
  };
  const done = (ok, reason, extra = {}) => {
    if (!ok && incomplete(previous)) {
      log(index, 'Retained partial set', reason);
      return previous;
    }
    const row = { ...entry, ok, reason, ...extra, ended: new Date().toISOString() };
    put(name, row);
    log(index, ok ? 'OK' : 'FAIL', x.title, reason);
    return row;
  };
  if (previous && (!recover || (previous.ok && !incomplete(previous)))) return previous;
  log('START', index, x.title, x.author);
  let stage = 'manifest';
  let indexers;
  try {
    const m = await abs.getAudioManifest(token, x.id, AbortSignal.timeout(15000));
    if (m.libraryId !== settings.absLibraryId || m.id !== x.id || !m.session.duration)
      throw Error('invalid recording');
    const volumes = audioParts(m.session, m.trackPaths);
    if (incomplete(previous) && (!volumes.length ||
        previous.audio !== recordingRevision(m.session, m.trackSizes))) throw Error('recording changed');
    if (recover && ((process.argv.includes('--single') && volumes.length) ||
        (process.argv.includes('--collections') && !volumes.length))) return;
    const book = createBook(x, m);
    const queryBook = ebookFromManifest(book, m.path, m.trackPaths?.[0], m.trackPaths?.at(-1));
    const checked = new Map();
    const verify = async candidate => {
      const key = JSON.stringify([candidate.file.revision, candidate.storyTitle, candidate.part?.number]);
      if (!checked.has(key)) {
        const result = await serial(() => checkRecording(abs, settings, m, candidate));
        checked.set(key, result);
        report('anchors', String(result?.anchors.length || 0));
      }
      return checked.get(key);
    };
    stage = 'attachment';
    const response = volumes.length ? null : await abs.fetchAttachedEbook(token, x.id, book.title).catch(() => null);
    let results = [];
    if (response) {
      const file = await readResponse(response).then(validateEbook).catch(() => null);
      if (file && file.format === 'epub') {
        const match = await verify({ file });
        if (match) results.push({ ...match, source: 'Audiobookshelf' });
      }
    }
    stage = 'indexers';
    indexers = new EbookIndexers(db, () => settings, config, {
      epubOnly: true, stagedSearch: true, stallMs: 45000, report,
    });
    let approximate;
    const adaptation = !volumes.length && isAudioAdaptation(book, m) && !speechEbookQuery(book, m)
      ? ebookMatch(normalizeEbookBook(book), book.defaultEdition) : undefined;
    const lookup = async (target, edition, proof) => {
      const check = async (file, source) => {
        if (await proof.verify(file)) return true;
        if (!proof.volume && adaptation && file.publicationTitle && adaptation.matchesTitle(file.publicationTitle) &&
            file.creator && adaptation.matchesAuthor(file.creator) && !approximate)
          approximate = { file, source, anchors: [] };
        return false;
      };
      const release = await indexers.find(target, edition, {
        ...proof, verify: file => check(file, 'Dramatized companion'),
      }).catch(() => { report('failure', 'no usable indexer download'); });
      if (release) return release;
      for (const catalog of ebookCatalogsFromEnvironment()) {
        if (catalog.anna && !process.env.ENABLE_MEMBER_DOWNLOADS) continue;
        const result = await searchEbookCatalog(catalog, target, edition).catch(() => null);
        if (result?.file?.format === 'epub' && await check(result.file, catalog.name))
          return { file: result.file, source: catalog.name };
      }
    };
    if (!results.length) results = await findRecordingCompanions({
      db, user, original: book, query: queryBook, manifest: m, lookup, verify, requireSpeech: true, report,
    });
    if (!results.length && approximate) results = [approximate];
    if (results.length) {
      stage = 'save';
      const { file, source, anchors, part, total } = results[0];
      const audio = recordingRevision(m.session, m.trackSizes);
      let volumes;
      if (part) {
        const fresh = await abs.getAudioManifest(token, x.id, AbortSignal.timeout(15000));
        if (fresh.id !== x.id || fresh.libraryId !== settings.absLibraryId ||
            recordingRevision(fresh.session, fresh.trackSizes) !== audio) throw Error('recording changed');
        db.exec('BEGIN IMMEDIATE');
        try {
          saveVolumes(db, user, book, m, results);
          volumes = publishedVolumes(db, user, book.id, m);
          for (const { id, revision } of volumes) {
            const pair = imports.passagePair(user, id);
            if (pair?.revision !== revision || pair.itemId !== x.id) throw Error('volume pairing');
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      } else await attach(book, m, file, source, anchors);
      return done(true, source, {
        sync: part ? (volumes.length === total ? 'volumes' : 'some volumes') :
          anchors[0]?.segment ? 'segments' : anchors.length ? 'speech' : 'adaptation (approximate)',
        revision: file.revision, anchors: anchors.length, sections: file.chapters.length,
        audio, volumes, total,
      });
    }
    return done(
      false,
      events.some((x) => x[0] === 'anchors')
        ? 'no verified alignment'
        : events.some((x) => x[0] === 'submit' || x[0] === 'reuse')
          ? 'download failed'
          : 'no matching EPUB',
    );
  } catch (e) {
    return done(false, stage + ' error: ' + (/^[a-zA-Z .-]{1,120}$/.test(e.message) ? e.message : e.name));
  } finally {
    indexers?.close();
  }
}
async function round() {
  const { round, total } = report();
  const selected = order.slice(total, total + batchSize);
  if (selected.length !== batchSize) throw Error('No more full rounds');
  log(
    'ROUND',
    round + 1,
    selected.map((x) => x.title),
  );
  const rows = await Promise.all(selected.map((x, i) => attempt(x, total + i + 1)));
  put('round-' + (round + 1), rows);
  log('SUMMARY', report());
}
async function audit() {
  const rows = Array.from({ length: state.round }, (_, i) => json('round-' + (i + 1))).flat();
  const results = [];
  const invalid = [];
  for (const original of rows) {
    if (lectures.has(original.id)) continue;
    const recovery = 'recovery-' + original.index;
    const row = exists(recovery) ? json(recovery) : original;
    const r = {
      index: row.index,
      title: row.title,
      author: row.author,
      round: Math.ceil(row.index / batchSize),
      recovered: row !== original && row.ok,
      source: row.ok ? row.reason : null,
      error: row.ok ? null : row.reason,
      anchors: row.anchors || 0,
      verified: false,
    };
    results.push(r);
    if (!row.ok) continue;
    try {
      if (row.id !== order[row.index - 1].id) throw Error('unexpected draw');
      const m = await abs.getAudioManifest(token, row.id, AbortSignal.timeout(15000));
      if (
        m.libraryId !== settings.absLibraryId ||
        m.session.libraryItemId !== row.id ||
        recordingRevision(m.session, m.trackSizes) !== row.audio
      ) throw Error('recording');
      const duration = m.session.duration;
      const parentId = 'abs::' + row.id;
      const volumes = row.volumes ?? [{id: parentId, revision: row.revision, anchors: row.anchors}];
      if (row.volumes) {
        const actual = db.prepare(
          'SELECT book_id, ordinal, total, start_seconds, end_seconds FROM ebook_volumes WHERE user_id=? AND parent_id=? ORDER BY ordinal'
        ).all(user, parentId);
        if (actual.length !== volumes.length || actual.some((v,i) =>
          v.book_id !== volumes[i].id || v.ordinal !== volumes[i].ordinal || v.total !== row.total ||
          v.start_seconds !== volumes[i].start || v.end_seconds !== volumes[i].end ||
          (i > 0 && v.start_seconds < actual[i-1].end_seconds))) throw Error('volume membership');
        r.volumes = volumes.map(({title, ordinal, start, end}) => ({title, ordinal, start, end}));
        r.total = row.total;
        r.sync = volumes.length === r.total ? 'volumes' : 'some volumes';
        r.anchors = 0;
      }
      for (const volume of volumes) {
        const {id, revision} = volume;
        const pair = imports.passagePair(user, id);
        const asset = imports.asset(user, id);
        if (pair?.itemId !== row.id || pair.revision !== revision ||
            hash('sha256',asset.bytes) !== revision || asset.format !== 'epub') throw Error('pair');
        const sections = passageSections(JSON.parse(asset.chapters_json));
        const last = sections.at(-1)?.paragraphs.at(-1);
        if (!last) throw Error('text');
        if (row.anchors === 0 && row.sync === 'adaptation (approximate)') {
          r.sync = 'approximate';
          continue;
        }
        const stored = db.prepare(
          'SELECT anchors_json FROM passage_maps WHERE item_id=? AND ebook_revision=? AND audio_revision=?'
        ).get(row.id, revision, row.audio);
        const anchors = JSON.parse(stored.anchors_json);
        const lastWord = last.start + last.words.length - 1;
        const points = withAudioEndpoints(anchors, duration, lastWord);
        if (anchors.length !== volume.anchors || anchors.length < 3 || points.length < 3 || points.some((a, i) =>
            (row.volumes && !a.segment) ||
            !Number.isFinite(a.time) || !Number.isSafeInteger(a.word) || a.word < 0 || a.word > lastWord ||
            a.time < (volume.start ?? 0) || a.time > (volume.end ?? duration) ||
            (i && points[i-1].time >= a.time))) throw Error('map');
        const groups = new Set(points.map(a => a.segment));
        for (const segment of groups) {
          const range = points.filter(a => a.segment === segment);
          if (range.length < 3) throw Error('short range');
          for (const f of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
            const seconds = f === 1 ? range.at(-1).time : range[0].time + (range.at(-1).time-range[0].time)*f;
            const word = project(points, seconds, 'time');
            const back = word == null ? null : project(points, word, 'word');
            if (back == null || Math.abs(back-seconds) > 0.1) throw Error('projection');
          }
        }
        if (row.volumes) r.anchors += anchors.length;
        else if (points[0].segment) {
          r.sync = 'segments';
          r.ranges = groups.size;
          r.coverage = Math.round(100 * points.reduce((s,p,i) =>
            s + (i && points[i-1].segment === p.segment ? p.time-points[i-1].time : 0),0) / duration);
        } else r.sync = points[0].word || points.at(-1).word !== lastWord ? 'partial' : 'speech';
      }
      if (r.sync === 'approximate') continue;
      r.verified = true;
    } catch {
      invalid.push(row.index);
    }
  }
  const verified = results.filter((r) => r.verified);
  const summary = {
    ...state,
    lectures: rows.length - results.length,
    eligible: results.length,
    paired: results.filter((r) => r.source).length,
    recovered: results.filter((r) => r.recovered).length,
    verified: verified.length,
    partial: verified.filter((r) => r.sync === 'partial').length,
    segmented: verified.filter(r => r.sync === 'segments').length,
    sets: verified.filter(r => r.volumes).map(r => [r.index, r.volumes.length, r.total]),
    invalid,
    unpaired: results.filter((r) => !r.source).map((r) => r.index),
  };
  let uninterrupted = [],
    longest = [];
  for (const row of results) {
    if (!row.verified || row.recovered || ['segments', 'some volumes'].includes(row.sync) || exists('interrupted-' + row.round)) uninterrupted = [];
    else {
      if (uninterrupted.length && uninterrupted.at(-1).index !== row.index - 1) uninterrupted = [];
      uninterrupted.push(row);
      if (uninterrupted.length > longest.length) longest = uninterrupted.slice();
    }
  }
  summary.verifiedBest = longest.length;
  summary.bestRange = [longest[0]?.index, longest.at(-1)?.index];
  console.log('AUDIT', summary);
  put('audit', { time: new Date().toISOString(), summary, results });
  if (invalid.length) process.exitCode = 1;
}

if (process.argv.includes('--audit')) await audit();
else if (process.argv.includes('--recover')) {
  // Reprocess unsuccessful downloads after a fix, keeping original scores intact.
  const pending = [];
  for (let r = 1; r <= state.round; r++) {
    const failed = json('round-' + r).filter((row) => {
      if ((row.ok && !incomplete(row)) || lectures.has(row.id)) return false;
      if (process.argv.includes('--storage-only'))
        return row.events.some(([event, detail]) => event === 'rejected' && detail === 'download or file error');
      if (process.argv.includes('--matching-updates'))
        return /&|\b(?:MAM|Book \d+|Volume \d+)$/i.test(row.title) ||
          normalizeKey(row.title) === normalizeKey(row.author || '') ||
          row.events.filter(([event]) => event === 'submit' || event === 'reuse').length >= 3;
      return true;
    });
    pending.push(...failed.filter(row => {
      const saved = exists('recovery-' + row.index) && json('recovery-' + row.index);
      return !saved?.ok || incomplete(saved);
    }));
  }
  // Preserve the recorded random order. Recovery is separate from scoring.
  const next = async () => {
    while (pending.length) {
      const row = pending.shift();
      await attempt(order[row.index - 1], row.index, true);
    }
  };
  await Promise.all(Array.from({ length: 4 }, next));
} else for (let n = 0; n < Number(process.env.ROUNDS || 1) && report().best < 20; n++) await round();
db.close();
