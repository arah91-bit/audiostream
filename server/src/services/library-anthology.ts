import type { AbsClient } from '../clients/abs.js';
import type { DiscoveryCandidate } from './discovery-grouping.js';
import { normalizeKey } from './grouping.js';
import { languageCode } from './narration-language.js';
import { orderedSource } from './multipart-publisher.js';
import { audioExtension, type StagedAudioFile } from './staged-audio-publisher.js';
import { verifiedLocalRecording } from './personal-recording.js';

export async function libraryAnthology(abs: AbsClient, libraryId: string, token: string, candidate: DiscoveryCandidate, signal: AbortSignal) {
  const recording = verifiedLocalRecording(candidate);
  if (!recording || recording.graphicAudio || recording.abridged || candidate.book.authors.length < 2) return null;
  const contents = [...(candidate.book.summary ?? '').matchAll(/^([^\r\n]+?) by ([^\r\n]+?), read by ([^\r\n]+)$/gim)];
  const authors = candidate.book.authors.map(normalizeKey);
  const readers = recording.metadata.narrators.map(normalizeKey);
  if (contents.length !== authors.length || contents.length > 32 ||
      new Set(contents.map(([, title]) => normalizeKey(title))).size !== contents.length ||
      !authors.every(author => contents.some(([, , name]) => normalizeKey(name) === author)) ||
      !contents.every(([, , , reader]) => readers.includes(normalizeKey(reader.replace(/\s*\([^()]*\)\s*$/, ''))))) return null;
  const files: StagedAudioFile[] = [];
  let seconds = 0;
  for (const [, title, author] of contents) {
    const id = await abs.findItemByAsinOrTitle(token, '', title, [author]);
    if (!id) return null;
    const item = await abs.getAudioManifest(token, id, signal);
    if (item.libraryId !== libraryId || normalizeKey(item.session.title) !== normalizeKey(title) ||
        !item.session.authors?.some(name => normalizeKey(name) === normalizeKey(author)) ||
        (item.language && languageCode(item.language) !== languageCode(recording.metadata.language)) ||
        !orderedSource({ ...item.session, chapters: [] }, 0)) return null;
    for (const [i, track] of item.session.tracks.entries()) {
      const extension = audioExtension(item.trackPaths[i] ?? '');
      const bytes = item.trackSizes[i];
      if (!extension || !bytes || !Number.isSafeInteger(bytes) || bytes < 1) return null;
      files.push({ extension, bytes, workTitle: item.session.title, open: signal => abs.fetchAudioStream(token, id, track.ino, undefined, undefined, signal) });
    }
    seconds += item.session.duration;
  }
  if (Math.abs(seconds - recording.minutes * 60) > recording.minutes * 60 * 0.05) return null;
  // Separate releases include their own introductions and credits. Validate the
  // assembled timeline against their measured sum and leave edition credits unset.
  return { ...recording, files, minutes: seconds / 60, metadata: { ...recording.metadata, narrators: [], asin: undefined } };
}
