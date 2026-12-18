import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { PDF_SCALE, passageSections, type PassagePosition, type PassageProjection } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SessionPayload } from '../lib/cookie.js';
import { playbackPositionVersion, type ReconcilePlaybackProgress } from '../services/playback-progress.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { EbookImports } from '../services/ebook-imports.js';
import { refinePassage } from '../services/passage-inference.js';
import { withAudioEndpoints, coarseAnchors, passageRange, projectPassage, refineAudioTime, recordingRevision, type PassageAnchor } from '../services/passage-map.js';

function validPosition(position: unknown): position is PassagePosition {
  if (!position || typeof position !== 'object') return false;
  const point = position as PassagePosition;
  return (point.kind === 'audio' || point.kind === 'text') && Number.isFinite(point.value) && point.value >= 0 &&
    Number.isSafeInteger(point.changedAt) && point.changedAt > 0 && point.changedAt <= Date.now() + 60_000;
}

interface VolumeBounds { start_seconds: number; end_seconds: number }

function readAnchors(json: string): PassageAnchor[] | null {
  try {
    const points = JSON.parse(json);
    return Array.isArray(points) && points.length && points.every(p =>
      Number.isFinite(p?.time) && Number.isSafeInteger(p?.word)) ? points : null;
  } catch {
    return null;
  }
}

function validSegments(points: PassageAnchor[], volume: VolumeBounds | undefined, duration: number, lastWord: number) {
  const start = volume?.start_seconds ?? 0, end = volume?.end_seconds ?? duration;
  if (!Number.isFinite(duration) || !Number.isFinite(start) || !Number.isFinite(end) ||
      start < 0 || end <= start || end > duration || !points.length || lastWord <= 0) return false;
  // Check every range, including those after the requested passage. A broken
  // second segment must not authorize a first-play jump to the first one.
  return points.every((p, i) => p.segment !== undefined && p.time >= start && p.time <= end &&
    p.word >= 0 && p.word <= lastWord && (p.segment === points[i - 1]?.segment || passageRange(points, p.time, 'time')));
}

function withinVolume(volume: VolumeBounds | undefined, time: number) {
  // A final anchor can mark the end of the text, but playback there would
  // start the next volume.
  return !volume || (time >= volume.start_seconds && time < volume.end_seconds);
}

export function registerPassageRoutes(
  app: FastifyInstance, db: DatabaseSync, abs: AbsClient, config: AppConfig, ebooks: EbookImports,
  settings: () => Readonly<Record<string, string>>, reconcileProgress: ReconcilePlaybackProgress,
) {
  const preHandler = makeAuthGuard(config);
  const cache = new Map<string, ReturnType<typeof passageSections>>();
  const inFlight = new Set<string>();
  const select = db.prepare(`SELECT kind, value, changed_at AS changedAt
    FROM passage_positions WHERE user_id = ? AND book_id = ? AND ebook_revision = ?`);
  const write = db.prepare(`INSERT INTO passage_positions (user_id, book_id, ebook_revision, kind, value, changed_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, book_id, ebook_revision) DO UPDATE SET
    kind = excluded.kind, value = excluded.value, changed_at = excluded.changed_at
    WHERE excluded.changed_at > passage_positions.changed_at`);

  function stored(user: string, id: string, revision: string) {
    return (select.get(user, id, revision) as unknown as PassagePosition | undefined) ?? null;
  }

  function save(user: string, id: string, revision: string, position: PassagePosition) {
    write.run(user, id, revision, position.kind, position.value, position.changedAt);
  }

  function sections(user: string, id: string, revision: string) {
    const existing = cache.get(revision);
    if (existing) return existing;
    const result = passageSections(ebooks.chapters(user, id) ?? []);
    if (cache.size >= 8) cache.delete(cache.keys().next().value!);
    cache.set(revision, result);
    return result;
  }

  const receipt = db.prepare('SELECT upstream_version, changed_at FROM playback_changes WHERE user_id = ? AND item_id = ?');

  function map(user: string, id: string, revision: string, itemId: string,
    manifest: Awaited<ReturnType<AbsClient['getAudioManifest']>>, fine: boolean) {
    const session = manifest.session;
    if (ebooks.readerAsset(user, id)?.format === 'pdf') {
      const anchors = session.libraryItemId === itemId && session.duration > 0
        ? [{ word: 0, time: 0 }, { word: PDF_SCALE, time: session.duration }] : [];
      return { anchors, lastWord: PDF_SCALE, supplied: false, bounded: false, layout: [], volume: undefined };
    }
    const layout = sections(user, id, revision);
    const last = layout.at(-1)?.paragraphs.at(-1);
    const lastWord = last ? last.start + last.words.length - 1 : 0;
    const audioRevision = recordingRevision(session, manifest.trackSizes);
    const volume = db.prepare('SELECT start_seconds, end_seconds FROM ebook_volumes WHERE user_id = ? AND book_id = ?')
      .get(user, id) as VolumeBounds | undefined;
    const supplied = db.prepare(`SELECT anchors_json FROM passage_maps
      WHERE item_id = ? AND ebook_revision = ? AND audio_revision = ?`)
      .get(itemId, revision, audioRevision) as { anchors_json: string } | undefined;
    const saved = supplied ? readAnchors(supplied.anchors_json) : [];
    const staleSegment = !supplied && db.prepare(`SELECT anchors_json FROM passage_maps
      WHERE item_id=? AND ebook_revision=?`).all(itemId, revision).some(row => {
      const previous = readAnchors(String(row.anchors_json));
      return !previous || previous.some(p => p.segment !== undefined);
    });
    // Never stretch a volume or excerpt over unrelated audio, including when
    // inference is disabled or the recording was replaced since import.
    const wrongItem = session.libraryItemId !== itemId || (manifest.id !== undefined && manifest.id !== itemId);
    const bounded = Boolean(volume || staleSegment || !saved || wrongItem || saved.some(p => p.segment !== undefined));
    if (bounded) {
      const anchors = !wrongItem && saved && validSegments(saved, volume, session.duration, lastWord) ? saved : [];
      return { anchors, bounded, supplied: Boolean(anchors.length), lastWord, layout, volume };
    }
    const anchors = fine && saved?.length ? withAudioEndpoints(saved, session.duration, lastWord)
      : coarseAnchors(ebooks.chapters(user, id) ?? [], session, lastWord);
    return { anchors, bounded, supplied: Boolean(fine && supplied), lastWord, layout, volume };
  }

  // The audio copy of a text checkpoint keeps the original activity timestamp.
  async function mirrorText(listener: SessionPayload, id: string, revision: string, itemId: string,
    duration: number, current: PassagePosition, time: number) {
    const stillCurrent = () => {
      const pair = ebooks.passagePair(listener.user.id, id);
      const source = stored(listener.user.id, id, revision);
      return pair?.revision === revision && pair.itemId === itemId && source?.kind === 'text' &&
        source.changedAt === current.changedAt && source.value === current.value;
    };
    if (!stillCurrent()) return;
    const value = Math.max(0, Math.min(duration, time));
    try {
      await reconcileProgress(listener, itemId, current.changedAt, { currentTime: value }, () =>
        abs.updateProgress(listener.absToken, itemId, { currentTime: value, duration, lastUpdate: current.changedAt }),
        stillCurrent);
    } catch (error) {
      // Only retry a failed mirror while its source is still authoritative.
      if (stillCurrent()) throw error;
    }
  }

  app.post<{ Body: { id: string; revision: string; position: PassagePosition; mirror?: boolean } }>(
    '/api/passages/checkpoint', { preHandler, bodyLimit: 4096 }, async (request, reply) => {
      const { id, revision, position, mirror } = request.body ?? {};
      const listener = request.session!;
      const user = listener.user.id;
      const pair = typeof id === 'string' && ebooks.passagePair(user, id);
      const asset = typeof id === 'string' && ebooks.readerAsset(user, id);
      if (!pair && asset && asset.revision === revision && validPosition(position) && position.kind === 'text' && !asset.itemId) {
        save(user, id, revision, position);
        return { position: stored(user, id, revision) };
      }
      if (!pair || pair.revision !== revision || !validPosition(position)) {
        return reply.code(400).send({ error: 'A current paired ebook and activity position are required' });
      }
      // The player also checkpoints independently of an explicit handoff.
      // An uncovered audio interval must not erase the reader's last word.
      if (position.kind === 'audio' && stored(user, id, revision)?.kind === 'text') {
        const bounded = db.prepare(`SELECT 1 FROM ebook_volumes WHERE user_id=? AND book_id=?
          UNION ALL SELECT 1 FROM passage_maps WHERE item_id=? AND ebook_revision=?
          AND CASE WHEN json_valid(anchors_json) THEN json_extract(anchors_json, '$[0].segment') IS NOT NULL ELSE 1 END LIMIT 1`)
          .get(user, id, pair.itemId, revision);
        if (bounded) {
          const manifest = await abs.getAudioManifest(listener.absToken, pair.itemId, AbortSignal.timeout(5000)).catch(() => null);
          if (!manifest) return { position: stored(user, id, revision) };
          const { anchors, volume } = map(user, id, revision, pair.itemId, manifest, true);
          if (!withinVolume(volume, position.value) || projectPassage(anchors, position.value, 'time') === null)
            return { position: stored(user, id, revision) };
        }
      }
      save(user, id, revision, position);
      if (mirror === true && position.kind === 'text' && stored(user, id, revision)?.changedAt === position.changedAt) {
        try {
          const manifest = await abs.getAudioManifest(listener.absToken, pair.itemId, AbortSignal.timeout(5000));
          const { anchors, lastWord, volume } = map(user, id, revision, pair.itemId, manifest, settings().passageSyncMode === 'fine');
          const time = projectPassage(anchors, position.value, 'word');
          if (time !== null && withinVolume(volume, time) && lastWord && manifest.session.duration) {
            await mirrorText(listener, id, revision, pair.itemId, manifest.session.duration, position, time);
          }
        } catch {
          return { position: stored(user, id, revision), retryMirror: true };
        }
      }
      return { position: stored(user, id, revision) };
    },
  );

  app.post<{ Body: { id: string; revision: string; position?: PassagePosition; offline?: boolean; target: 'text' | 'audio' } }>(
    '/api/passages/resolve', { preHandler, bodyLimit: 4096 }, async (request, reply) => {
      const { id, revision, position, target } = request.body ?? {};
      const listener = request.session!;
      const { user, absToken } = listener;
      const pair = typeof id === 'string' && ebooks.passagePair(user.id, id);
      const asset = typeof id === 'string' && ebooks.readerAsset(user.id, id);
      if (!pair && asset && asset.revision === revision && !asset.itemId && target === 'text') {
        const saved = stored(user.id, id, revision);
        return { position: saved, word: saved?.value ?? null, time: null, accuracy: 'exact' };
      }
      if (!pair || pair.revision !== revision || (target !== 'text' && target !== 'audio') ||
          (position !== undefined && !validPosition(position))) {
        return reply.code(400).send({ error: 'A current paired ebook is required' });
      }
      const options = settings();
      const [manifest, upstream] = await Promise.all([
        abs.getAudioManifest(absToken, pair.itemId, AbortSignal.timeout(5000)),
        abs.getItemProgress(absToken, pair.itemId, AbortSignal.timeout(5000)).catch(() => null),
      ]);
      const { session } = manifest;
      const fine = (!asset || asset.format !== 'pdf') && options.passageSyncMode === 'fine';
      const { layout, lastWord, anchors, supplied, volume, bounded } = map(user.id, id, revision, pair.itemId, manifest, fine);
      const saved = stored(user.id, id, revision);
      let current = saved;
      const accepted = upstream && receipt.get(user.id, pair.itemId);
      const upstreamAt = upstream && accepted?.upstream_version === playbackPositionVersion(upstream)
        ? Number(accepted.changed_at) : upstream?.lastUpdate ?? 0;
      if (upstream && withinVolume(volume, upstream.currentTime) &&
          upstreamAt > (current?.changedAt ?? 0) && upstreamAt > (position?.changedAt ?? 0) &&
          !(position?.kind === 'audio' && Math.abs(upstream.currentTime - position.value) < 3)) {
        current = { kind: 'audio', value: upstream.currentTime, changedAt: upstreamAt };
      }
      if (request.body.offline === true) {
        return { anchors, position: current, duration: session.duration, itemId: session.libraryItemId,
          tracks: session.tracks.map(t => [t.ino, t.startOffset, t.duration]) };
      }
      if (position && position.changedAt > (current?.changedAt ?? 0)) current = position;
      if (!current && bounded && target === 'audio') {
        if (anchors.length) {
          return { position: null, time: anchors[0].time, word: anchors[0].word, accuracy: 'index' } satisfies PassageProjection;
        }
        if (!volume) return reply.code(409).send({ error: 'No current audio map for this excerpt.' });
      }
      function projection(point: PassagePosition | null): PassageProjection {
        const result: PassageProjection = { position: point, word: null, time: null, accuracy: 'exact' };
        if (!point || !lastWord || !session.duration) return result;
        const from = point.kind === 'audio' ? 'time' : 'word';
        const value = Math.min(point.value, from === 'time' ? session.duration : lastWord);
        const mapped = projectPassage(anchors, point.value, from);
        result.time = from === 'time' ? value : mapped;
        result.word = from === 'word' ? value : mapped;
        if (bounded && (mapped === null || result.time === null || !withinVolume(volume, result.time))) {
          result.time = null;
          if (from === 'time') result.word = null;
          if (target === 'text' && from === 'time' && saved?.kind === 'text') {
            return { position: saved, word: Math.min(lastWord, saved.value), time: null, accuracy: 'exact' };
          }
        }
        result.accuracy = point.kind === target ? 'exact' : supplied ? 'index' : 'coarse';
        return result;
      }
      let result = projection(current);
      // A handoff in an unrecorded chapter must not overwrite the last good
      // checkpoint or move playback. Explicit reader checkpoints remain local.
      if (!current || result.time === null || result.word === null) return result;
      if (current !== saved) save(user.id, id, revision, current);

      const lock = `${pair.itemId}/${revision}`;
      if (current.kind !== target && fine && options.speechUrl && !inFlight.has(lock) &&
          inFlight.size < 2 && result.time < session.duration - 3) {
        inFlight.add(lock);
        try {
          const words = layout.flatMap((section) => section.paragraphs.flatMap((part) => part.words));
          const deadline = AbortSignal.timeout(10_000);
          const sample = (time: number) => refinePassage(abs, absToken, session, time, words, options, deadline);
          const match = await sample(result.time);
          if (match && stored(user.id, id, revision)?.changedAt === current.changedAt) {
            const range = passageRange(anchors, result.time, 'time');
            if (range && target === 'text') {
              const mappedWord = projectPassage(range, match.time, 'time');
              if (mappedWord !== null && projectPassage(range, match.word, 'word') !== null) {
                const corrected = match.word + result.word - mappedWord;
                if (projectPassage(range, corrected, 'word') !== null) {
                  result.word = corrected;
                  result.accuracy = match.accuracy;
                }
              }
            } else if (range) {
              const confirm = supplied && match.accuracy === 'speech' ? async (time: number) => {
                const second = await sample(time);
                return second?.accuracy === 'speech' ? second : null;
              } : undefined;
              const estimate = await refineAudioTime(range, result.word, match, confirm);
              if (estimate !== undefined && withinVolume(volume, estimate) &&
                  stored(user.id, id, revision)?.changedAt === current.changedAt) {
                result.time = estimate;
                result.accuracy = match.accuracy;
              }
            }
          }
        } catch {
          // The saved map or Coarse projection is still available when inference is slow or offline.
        } finally {
          inFlight.delete(lock);
        }
      }
      const newest = stored(user.id, id, revision);
      if (newest && newest.changedAt > current.changedAt) result = projection(newest);
      if (result.time === null || result.word === null) return result;
      result.word = Math.max(0, Math.min(lastWord, Math.round(result.word)));
      result.time = Math.max(0, Math.min(session.duration, result.time));
      if (target === 'audio' && result.position?.kind === 'text') {
        await mirrorText(listener, id, revision, pair.itemId, session.duration, result.position, result.time)
          .catch(() => {});
      }
      return result;
    },
  );
}
