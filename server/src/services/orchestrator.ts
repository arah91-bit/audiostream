import { isWorkRecording } from '@audiostream/shared';
import { AcquisitionError, RecordingMismatch } from '../lib/acquisition-error.js';
import { narrationLanguage } from './narration-language.js';
import { searchSelection } from '../db/indexer-priorities.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import type { LibrivoxPublisher } from './librivox-publisher.js';
import type { CatalogBook, Edition, GrabJob, PlaybackSession, QualityProfile, SavedBook } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import { SpokarrHttpError, type SpokarrBook, type SpokarrClient, type SpokarrRequest } from '../clients/spokarr.js';
import { extractPartInfo, normalizeKey, stripReleaseNoise } from './grouping.js';
import type { MultipartPublisher, MultipartSource } from './multipart-publisher.js';
import type { DiscoveryCandidate } from './discovery-grouping.js';
import { manualGrabId, type ExternalRecordingSource, type SpokarrManualGrab } from './spokarr-manual-grab.js';

import { torboxGrabId, type TorboxAccount, type TorboxPublic } from './torbox-account.js';

import { compareQuality } from './quality-ranking.js';

import { isPersonalGrab, NoCompatiblePersonalRelease, personalGrabId, type PersonalGrab } from './personal-grab.js';

const isTorboxGrab = (job: GrabJob) => /^grab-torbox-(?:public-)?[a-f0-9]{64}$/.test(job.id);
const isPublicTorboxGrab = (id: string) => id.startsWith('grab-torbox-public-');

const wrongBookMessage = 'The downloader selected a different book. No matching copy was imported.';
class WrongBook extends RecordingMismatch {}

const LEGACY_GRAB_TIMEOUT_MESSAGE =
  'This download is taking longer than expected. It will finish in the background.';

interface PersonalGrabOptions {
  onExcludedLanguage?: (code: string) => void;
  absToken?: string;
  onStart?: (job: GrabJob) => void;
  allowCloudFallback?: boolean;
  resumeRemote?: boolean;
}

interface PersonalFallback {
  recording: string;
  cloud_allowed: number;
  alternate_route: 'public' | 'account' | 'spokarr' | 'manual' | null;
  alternate_scope: string | null;
}

type JobListener = (job: GrabJob) => void;

interface RemoteGrabTracking {
  triggeredScan: boolean;
  primaryRequestId?: string;
  missingMultipartRequests?: boolean;
}

type RemoteBook = SpokarrBook & { request?: SpokarrRequest | null };

async function multipartRequests(spokarr: SpokarrClient, books: RemoteBook[], asins: string[]) {
  const queue = books.some((book, index) => book.request?.asin !== asins[index])
    ? await spokarr.getRequests()
    : [];
  return books.map((book, index) => {
    const asin = asins[index];
    return book.request?.asin === asin ? book.request : queue.find((request) => request.asin === asin);
  });
}

function partSequenceProblem(books: RemoteBook[], asins?: string[]): string | null {
  if (asins && (new Set(asins).size !== asins.length || books.some((book, index) => book.asin?.toUpperCase() !== asins[index]))) {
    return 'The parts of this audiobook could not be verified in listening order.';
  }
  const parts = books.map((book) => extractPartInfo(book.title ?? ''));
  const total = Math.max(...parts.map((part) => part?.totalParts ?? 1));
  if (total === 1 && books.length === 1) return null;

  const numbers = new Set(parts.filter((part) => part?.totalParts === total).map((part) => part!.partNumber));
  for (let part = 1; part <= total; part++) {
    if (!numbers.has(part)) return `This audiobook is missing Part ${part} of ${total}.`;
  }

  const key = (book: SpokarrBook) => [
    normalizeKey(stripReleaseNoise(book.title)),
    normalizeKey(book.authors?.[0] ?? ''),
  ].join('::');
  if (
    total < 2 ||
    total !== books.length ||
    books.some((book, index) => key(book) !== key(books[0]) || parts[index]?.partNumber !== index + 1)
  ) {
    return 'The parts of this audiobook could not be verified in listening order.';
  }
  return null;
}

function failedPartStatus(state?: string): boolean {
  return state === 'not_found' || state === 'failed' || state === 'declined';
}

function castMatches(expected: string[], actual: string[]): boolean {
  const sortedNames = (names: string[]) => names.map(normalizeKey).filter(Boolean).sort();
  const required = sortedNames(expected);
  if (!required.length) return true;
  const credited = sortedNames(actual);
  return required.length === credited.length && required.every((name, i) => name === credited[i]);
}

function completeTimeline(playback: PlaybackSession, books: RemoteBook[], requireChapters = true): boolean {
  const { tracks, chapters, duration } = playback;
  if (!Number.isFinite(duration) || duration <= 0 || !tracks.length || (requireChapters && !chapters.length)) return false;

  // Catalog runtimes are rounded to minutes. For releases with runtimes, reject
  // a manifest that is shorter than the sum even after allowing for rounding.
  const minimumDuration = books.reduce((total, book) => total + Math.max(0, (book.minutes ?? 0) - 1) * 60, 0);
  if (requireChapters && duration < minimumDuration) return false;

  let nextOffset = 0;
  const trackFiles = new Set<string>();
  for (const [index, track] of tracks.entries()) {
    if (
      !Number.isInteger(track.index) || track.index < 0 || !track.ino ||
      !Number.isFinite(track.duration) || track.duration <= 0 ||
      !Number.isFinite(track.startOffset) || Math.abs(track.startOffset - nextOffset) > 0.1 ||
      (index > 0 && track.index <= tracks[index - 1].index) ||
      trackFiles.has(track.ino)
    ) return false;
    trackFiles.add(track.ino);
    nextOffset += track.duration;
  }
  if (Math.abs(nextOffset - duration) > 0.1) return false;

  let previousEnd = 0;
  const chapterIds = new Set<number>();
  for (const chapter of chapters) {
    if (
      !Number.isInteger(chapter.id) || !Number.isFinite(chapter.start) || !Number.isFinite(chapter.end) ||
      chapter.start < previousEnd - 0.1 || chapter.end <= chapter.start ||
      chapter.end > duration + 0.1 || chapterIds.has(chapter.id)
    ) return false;
    chapterIds.add(chapter.id);
    previousEnd = chapter.end;
  }
  return true;
}

interface InternalJob {
  job: GrabJob;
  listeners: Set<JobListener>;
  failure?: Promise<void>;
  running: boolean;
  absToken?: string;
  spokarrListenerTokens?: Set<string>;
  wakePoll?: () => void;
  refreshRequested?: boolean;
  authors: string[];
  tracking: RemoteGrabTracking;
  manualScope?: string;
  torboxScope?: string;
  personalScope?: string;
  manualListenerTokens?: Set<string>;
}

export function makeGrabJobId(asins: string[]): string {
  return `grab-${asins.map((a) => a.trim().toUpperCase()).join('_')}`;
}

export function parseGrabJobAsins(jobId: string): string[] | null {
  const match = /^grab-([A-Z0-9]{10}(?:_[A-Z0-9]{10})*)$/i.exec(jobId.trim());
  if (!match) return null;
  return match[1].split('_').map((a) => a.toUpperCase());
}

function isTerminalGrabStatus(status: GrabJob['status']): boolean {
  return status === 'ready' || status === 'failed';
}

function hasGrabChanged(previous: GrabJob, current: GrabJob): boolean {
  return (
    previous.title !== current.title ||
    previous.status !== current.status ||
    previous.progress !== current.progress ||
    previous.message !== current.message ||
    previous.libraryItemId !== current.libraryItemId
  );
}

export class GrabOrchestrator {
  private closed = false;
  private jobs = new Map<string, InternalJob>();
  private keyToJobId = new Map<string, string>();
  private torboxSelections = new Map<string, ReturnType<GrabOrchestrator['selectTorboxRoute']>>();

  constructor(
    private readonly spokarr: SpokarrClient,
    private readonly pollIntervalMs = 2500,
    private readonly abs?: Pick<
      AbsClient,
      'triggerScan' | 'findItemByAsinOrTitle' | 'getDownloadSession' | 'getAudioManifest'
    >,
    private readonly captureFailure?: (job: GrabJob) => Promise<GrabJob>,
    private readonly multipart?: {
      spokarr: SpokarrClient;
      publisher: MultipartPublisher;
      isConfigured: () => boolean;
    },
    private readonly librivox?: LibrivoxPublisher,
    private readonly manual?: SpokarrManualGrab,
    private readonly torbox?: TorboxAccount,
    private readonly publicTorbox?: TorboxPublic,
    private readonly personal?: PersonalGrab,
    private readonly loadVerifiedAsinRecording?: (title: string, asins: string[]) => Promise<DiscoveryCandidate | null>,
    private readonly db?: DatabaseSync,
    private readonly canAcquireSpokarr?: () => boolean,
    private readonly qualityProfile?: (id: string) => QualityProfile,
    private readonly assignProfile?: (id: string, title: string, routes: string[]) => void,
    private readonly noteLanguage?: (id:string,code:string,evidence:string) => void,
  ) {}

  close(): void {
    this.closed = true;
    for (const entry of this.jobs.values()) entry.wakePoll?.();
  }

  libraryChanged(_userId: string, token: string): void {
    // Socket events only wake the normal verification path for this listener.
    for (const entry of this.jobs.values()) {
      if (!entry.running || entry.job.status !== 'processing' ||
          !(entry.spokarrListenerTokens?.has(token) || entry.manualListenerTokens?.has(token))) continue;
      if (entry.wakePoll) entry.wakePoll();
      else entry.refreshRequested = true;
    }
  }

  getJob(jobId: string): GrabJob | null {
    return this.jobs.get(jobId)?.job ?? null;
  }

  subscribe(jobId: string, listener: JobListener, absToken?: string): () => void {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      return () => {};
    }
    let active = true;
    const runInListenerContext = AsyncLocalStorage.snapshot();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const deliver = (job: GrabJob) => {
      if (!active || this.closed) return;
      if (job.status !== 'ready') {
        listener(job);
        return;
      }
      void runInListenerContext(() => this.forListener(job, absToken)).then((visible) => {
        if (!active || this.closed) return;
        listener(visible);
        if (visible.status === 'processing' && absToken) {
          if (!active) return;
          retry = setTimeout(() => deliver(job), this.pollIntervalMs);
          retry.unref();
        }
      });
    };
    entry.listeners.add(deliver);
    deliver(entry.job);
    return () => {
      active = false;
      clearTimeout(retry);
      entry.listeners.delete(deliver);
    };
  }

  private async forListener(job: GrabJob, absToken?: string): Promise<GrabJob> {
    if (!job.libraryItemId || job.status !== 'ready') return job;
    if (isPersonalGrab(job.id)) {
      const scope = this.personal?.scope();
      if (absToken && this.personal && scope && this.jobs.get(job.id)?.personalScope === scope) {
        const fallback = this.personalFallback(job.id, scope);
        const authorized = await this.verifyPersonalForListener(job, scope, fallback, absToken);
        if (authorized) return job;
      }
      return { ...job, status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null };
    }
    if (isTorboxGrab(job)) {
      const torbox = this.torboxFor(job.id);
      if (absToken && torbox && this.jobs.get(job.id)?.torboxScope === torbox.scope() &&
          await torbox.verifyForListener(job.id, job.libraryItemId, absToken).catch(() => false)) return job;
      return { ...job, status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null };
    }
    if (job.source?.provider === 'librivox' && absToken &&
        await this.librivox?.verifyForListener(job.source.recordingId, job.libraryItemId, absToken).catch(() => false)) {
      return job;
    }
    if (isWorkRecording(job.source) && absToken && this.manual &&
        this.jobs.get(job.id)?.manualScope === this.manual.scope() &&
        await this.manual.verify(job.id, this.manual.scope(), job.libraryItemId, absToken).catch(() => false)) {
      return job;
    }
    if (!job.source && absToken && await this.verifySpokarrForListener(job, absToken)) return job;
    return { ...job, status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null };
  }

  private async verifySpokarrForListener(job: GrabJob, absToken: string): Promise<boolean> {
    const snapshot = await this.inspectRemoteGrabState({
      jobId: job.id, fallbackTitle: job.title, asins: job.asins,
      fallbackAuthors: [], absToken,
      tracking: this.jobs.get(job.id)?.tracking,
    }).catch(() => null);
    return snapshot?.job.status === 'ready' && snapshot.job.libraryItemId === job.libraryItemId;
  }

  private async verifyPersonalForListener(
    job: GrabJob, scope: string, fallback: PersonalFallback | undefined, token: string,
  ): Promise<boolean> {
    const itemId = job.libraryItemId!;
    const route = fallback?.alternate_route;
    const alternateScope = fallback?.alternate_scope;
    if (!route && this.librivox && await this.librivox.verifyForListener(job.id, itemId, token).catch(() => false)) return true;
    if (!route) return this.personal!.verify(job.id, scope, itemId, token).catch(() => false);
    if (route === 'spokarr') {
      return alternateScope === this.manual?.scope() &&
        this.verifySpokarrForListener(job, token);
    }
    if (route === 'manual') {
      return this.manual?.scope() === alternateScope &&
        Boolean(await this.manual?.verify(job.id, alternateScope!, itemId, token).catch(() => false));
    }
    const alternateId = torboxGrabId(job.asins, job.source, route === 'public');
    const alternate = this.torboxFor(alternateId);
    return alternate?.scope() === alternateScope &&
      Boolean(await alternate?.verifyForListener(alternateId, itemId, token).catch(() => false));
  }

  private emit(entry: InternalJob, patch: Partial<GrabJob>) {
    entry.job = { ...entry.job, ...patch };
    for (const listener of entry.listeners) {
      listener(entry.job);
    }
  }

  private sourceEnabled(route: string) {
    return !this.db || searchSelection(this.db,route)(0);
  }

  canAcquireLibrivox(): boolean {
    return this.librivox?.isConfigured() ?? false;
  }

  async startLibrivoxGrab(
    source: Extract<NonNullable<GrabJob['source']>, { provider: 'librivox' }>,
    title: string,
    options?: { absToken?: string; onStart?: (job: GrabJob) => void },
  ): Promise<GrabJob> {
    const id = `grab-librivox-${source.recordingId}`;
    const existing = this.jobs.get(id);
    if (existing && existing.job.status !== 'failed') {
      if (existing.failure) {
        await existing.failure;
        return this.startLibrivoxGrab(source, title, options);
      }
      const visible = await this.forListener(existing.job, options?.absToken);
      options?.onStart?.(visible);
      return visible;
    }
    const job: GrabJob = {
      id, title, source, asins: [], status: 'searching', progress: 0,
      message: 'Preparing the selected LibriVox recording…', libraryItemId: null,
    };
    const entry: InternalJob = {
      job, listeners: existing?.listeners ?? new Set(), running: true, authors: [],
      tracking: { triggeredScan: false },
    };
    options?.onStart?.(job);
    this.jobs.set(id, entry);
    const operation = this.librivox!.acquire(source.recordingId, (patch) => this.emit(entry, patch));
    void operation.then((libraryItemId) => {
      if (!this.closed) this.emit(entry, { status: 'ready', progress: 100, message: null, libraryItemId });
    }, async () => {
      if (!this.closed) await this.reportFailure(entry, {
        ...entry.job, status: 'failed', message: 'LibriVox import failed. Play again to retry the recording.',
      });
    }).finally(() => { entry.running = false; });
    return job;
  }

  canAcquirePersonal(identity?: Pick<GrabJob, 'asins' | 'source'>): boolean {
    const personal = this.personal;
    if (!personal || (identity && (identity.asins.length > 1 || identity.source?.provider === 'librivox'))) return false;
    return personal.isConfigured() || (!!identity && this.hasPersonalRecording(identity));
  }

  hasPersonalRecording(identity: Pick<GrabJob, 'asins' | 'source'>): boolean {
    return this.personal?.canResume(personalGrabId(identity), this.personal.scope()) ?? false;
  }

  async startPersonalGrab(
    identity: Pick<GrabJob, 'asins' | 'source'>,
    title: string,
    candidate: DiscoveryCandidate | null,
    options: PersonalGrabOptions = {},
  ): Promise<GrabJob> {
    const personal = this.personal!;
    const id = personalGrabId(identity);
    const scope = personal.scope();
    const verified = candidate ? personal.prepare(id, scope, candidate) : personal.canResume(id, scope);
    if (verified && candidate) {
      // Only catalog metadata is persisted for public lookup. Personal release
      // fingerprints and payloads stay inside PersonalGrab.
      this.db?.prepare(`INSERT OR IGNORE INTO personal_grab_fallbacks (job_id, scope, recording)
        VALUES (?, ?, ?)`).run(id, scope, JSON.stringify(candidate));
    }
    if (verified && options.allowCloudFallback) {
      this.db?.prepare(`UPDATE personal_grab_fallbacks SET cloud_allowed = 1
        WHERE job_id = ? AND scope = ?`).run(id, scope);
    }
    const existing = this.jobs.get(id);
    if (existing?.personalScope === scope && existing.job.status !== 'failed') {
      if (existing.failure) {
        await existing.failure;
        return this.startPersonalGrab(identity, title, candidate, options);
      }
      if (options.absToken) {
        existing.absToken ??= options.absToken;
        existing.manualListenerTokens?.add(options.absToken);
      }
      const visible = await this.forListener(existing.job, options.absToken);
      options.onStart?.(visible);
      return visible;
    }
    const job: GrabJob = { ...identity, id, title: candidate?.book.defaultEdition.title ?? title, status: 'searching', progress: 0,
      message: 'Searching for a compatible personal release…', libraryItemId: null };
    const entry: InternalJob = {
      job, listeners: new Set(), running: true, authors: [], personalScope: scope,
      absToken: options.absToken,
      manualListenerTokens: new Set(options.absToken ? [options.absToken] : []),
      tracking: { triggeredScan: false },
    };
    options.onStart?.(job);
    this.jobs.set(id, entry);
    const current = () => !this.closed && this.jobs.get(id) === entry;
    const operation = verified
      ? this.acquirePersonalRecording(entry, scope, (patch) => {
        if (current() && hasGrabChanged(entry.job, { ...entry.job, ...patch })) this.emit(entry, patch);
      }, current, options.resumeRemote === true)
      : Promise.reject(new Error('The personal recording could not be verified.'));
    void operation.then((libraryItemId) => {
      if (current() && libraryItemId) this.emit(entry, { status: 'ready', progress: 100, message: null, libraryItemId });
    }, async (error) => {
      if (current()) await this.reportFailure(entry, {
        ...entry.job, status: 'failed', message: (error as NodeJS.ErrnoException)?.code === 'ESTALE' ? 'The library storage mount is stale. Reconnect it and retry the import.' :
          error instanceof AcquisitionError ? error.message : 'A compatible local copy of the selected recording could not be imported.',
      });
    }).finally(() => { entry.running = false; });
    return job;
  }

  private personalFallback(id: string, scope: string): PersonalFallback | undefined {
    return this.db?.prepare(`SELECT recording, cloud_allowed, alternate_route, alternate_scope FROM personal_grab_fallbacks
      WHERE job_id = ? AND scope = ?`).get(id, scope) as PersonalFallback | undefined;
  }

  private async acquirePersonalRecording(
    entry: InternalJob,
    scope: string,
    update: (patch: Partial<GrabJob>) => void,
    current: () => boolean,
    resumeRemote: boolean,
  ): Promise<string | null> {
    const { job } = entry;
    const fallback = this.personalFallback(job.id, scope);
    if (fallback && entry.absToken) {
      const anthology = await this.personal?.assembleAnthology?.(job.id, scope, JSON.parse(fallback.recording), entry.absToken, update);
      if (anthology && current()) {
        this.db!.prepare('UPDATE personal_grab_fallbacks SET alternate_route=NULL, alternate_scope=NULL WHERE job_id=? AND scope=?').run(job.id, scope);
        return anthology;
      }
    }
    const tryPublishedWork = async () => {
      if (!fallback || !this.sourceEnabled('librivox') || !this.librivox?.isConfigured()) return null;
      const item = await this.librivox.acquireWork(job.id, JSON.parse(fallback.recording), update);
      if (item && current()) this.db!.prepare('UPDATE personal_grab_fallbacks SET alternate_route=NULL, alternate_scope=NULL WHERE job_id=? AND scope=?').run(job.id, scope);
      return item;
    };
    const trySpokarr = async (alternateScope: string, resume: boolean) => {
      try {
        return await this.runAlternateSpokarr(entry, 'spokarr', alternateScope, update, current, resume);
      } catch (error) {
        if (!(error instanceof WrongBook) || !fallback || !current()) throw error;
        entry.running = true;
        update({ status: 'searching', progress: 0, message: 'Wrong book returned. Checking other sources…' });
        try {
          const local = await this.personal!.run(job.id, scope, update);
          this.db!.prepare('UPDATE personal_grab_fallbacks SET alternate_route=NULL, alternate_scope=NULL WHERE job_id=? AND scope=?').run(job.id, scope);
          return local;
        } catch (localError) {
          if (!(localError instanceof NoCompatiblePersonalRelease || localError instanceof RecordingMismatch)) throw localError;
        }
        const published = await tryPublishedWork();
        if (published) return published;
        if (fallback.cloud_allowed) {
          const other = await this.prepareTorboxRoute(JSON.parse(fallback.recording), job.asins, job.source);
          if (other && other !== 'unavailable' && current()) {
            this.db!.prepare('UPDATE personal_grab_fallbacks SET alternate_route=?, alternate_scope=? WHERE job_id=? AND scope=?')
              .run(isPublicTorboxGrab(other.id) ? 'public' : 'account', other.scope, job.id, scope);
            return other.client.acquire(other.id, update);
          }
          if (other === 'unavailable') throw new AcquisitionError('The downloader returned a different book and the alternative search could not finish.');
        }
        throw new AcquisitionError('The downloader returned a different book. Other enabled sources found no compatible copy.');
      }
    };
    if (fallback?.alternate_scope) {
      const recovered = await this.personal?.recoverCompleted(job.id, scope, update);
      if (recovered && current()) {
        this.db!.prepare('UPDATE personal_grab_fallbacks SET alternate_route=NULL, alternate_scope=NULL WHERE job_id=? AND scope=?').run(job.id, scope);
        return recovered;
      }
      if (!resumeRemote) {
        const item = await tryPublishedWork();
        if (item) return item;
      }
      const tryLocal = async () => {
        const itemId = await this.personal!.run(job.id, scope, update);
        if (!current()) throw new Error('The import was interrupted.');
        this.db!.prepare('UPDATE personal_grab_fallbacks SET alternate_route = NULL, alternate_scope = NULL WHERE job_id = ? AND scope = ?')
          .run(job.id, scope);
        return itemId;
      };
      if (fallback.alternate_route === 'spokarr' || fallback.alternate_route === 'manual') {
        if (this.manual?.scope() !== fallback.alternate_scope || !this.canAcquireSpokarr?.()) {
          throw new Error('The selected Spokarr route is unavailable.');
        }
        if (!resumeRemote && fallback.alternate_route === 'spokarr' && job.asins.length === 1) {
          const remote = await this.spokarr.getBook(job.asins[0]).catch(() => null);
          if (!remote?.request || failedPartStatus(remote.request.status)) {
            try { return await tryLocal(); } catch (cause) {
              if (!(cause instanceof NoCompatiblePersonalRelease || cause instanceof RecordingMismatch)) throw cause;
            }
          }
        }
        if (fallback.alternate_route === 'spokarr') return trySpokarr(fallback.alternate_scope, resumeRemote);
        return this.runAlternateSpokarr(entry, fallback.alternate_route, fallback.alternate_scope, update, current, resumeRemote);
      }
      const alternateId = torboxGrabId(job.asins, job.source, fallback.alternate_route === 'public');
      const alternate = this.torboxFor(alternateId);
      if (alternate?.scope() !== fallback.alternate_scope || !alternate.canResume(alternateId)) {
        throw new Error('The selected alternative acquisition route is unavailable.');
      }
      if (fallback.alternate_route === 'public' && this.publicTorbox?.waitingForFallbackSlot(alternateId)) {
        try { return await tryLocal(); } catch (error) {
          if (!(error instanceof NoCompatiblePersonalRelease || error instanceof RecordingMismatch)) throw error;
        }
      }
      try { return await alternate.acquire(alternateId, update); } catch (error) {
        if (!(error instanceof RecordingMismatch) || !current()) throw error;
        try { return await tryLocal(); } catch (localError) {
          if (localError instanceof NoCompatiblePersonalRelease) throw error;
          throw localError;
        }
      }
    }

    try {
      return await this.personal!.run(job.id, scope, update);
    } catch (error) {
      if (!(error instanceof NoCompatiblePersonalRelease || error instanceof RecordingMismatch) || !current()) throw error;
      const permitted = this.personalFallback(job.id, scope);
      if (!permitted) throw error;
      const published = await tryPublishedWork();
      if (published) return published;

      const candidate = JSON.parse(permitted.recording) as DiscoveryCandidate;
      const select = (route: NonNullable<PersonalFallback['alternate_route']>, alternateScope: string) => {
        this.db!.prepare(`UPDATE personal_grab_fallbacks SET alternate_route = ?, alternate_scope = ?
          WHERE job_id = ? AND scope = ?`).run(route, alternateScope, job.id, scope);
      };
      if (permitted.cloud_allowed) {
        const alternate = await this.prepareTorboxRoute(candidate, job.asins, job.source);
        if (!current()) throw error;
        if (alternate === 'unavailable') throw new AcquisitionError('The public search could not confirm a usable release.');
        if (alternate) {
          select(isPublicTorboxGrab(alternate.id) ? 'public' : 'account', alternate.scope);
          return alternate.client.acquire(alternate.id, update);
        }
      }

      const spokarrScope = this.manual?.scope();
      if (!spokarrScope || !this.sourceEnabled('spokarr') || !this.canAcquireSpokarr?.()) throw error;
      if (job.asins.length === 1) {
        const [asin] = job.asins;
        const spokarrBook = await this.spokarr.getBook(asin).catch((cause: unknown) => {
          if (cause instanceof SpokarrHttpError && cause.status === 429) {
            throw new AcquisitionError('No compatible release was found on the other sources. Spokarr sign-in is rate limited. Retry after the provider cooldown.');
          }
          return null;
        });
        if (!current() || this.manual?.scope() !== spokarrScope) throw error;
        if (spokarrBook?.asin?.toUpperCase() !== asin || partSequenceProblem([spokarrBook])) {
          throw new AcquisitionError('No available source could supply this audiobook.');
        }
        select('spokarr', spokarrScope);
        return trySpokarr(spokarrScope, false);
      }
      if (!this.manual?.prepare(job.id, spokarrScope, candidate)) throw error;
      select('manual', spokarrScope);
      return this.runAlternateSpokarr(entry, 'manual', spokarrScope, update, current, false);
    }
  }

  private async runAlternateSpokarr(
    entry: InternalJob,
    route: 'spokarr' | 'manual',
    scope: string,
    update: (patch: Partial<GrabJob>) => void,
    current: () => boolean,
    resumeRemote: boolean,
  ): Promise<null> {
    if (route === 'manual') {
      await this.manual!.run(entry.job.id, scope, () => entry.manualListenerTokens!, update,
        () => !current() || this.manual!.scope() !== scope, this.pollIntervalMs, !resumeRemote);
      return null;
    }

    // An existing remote request only needs polling. Its first lookup can fail
    // during service startup just as any later poll can.
    if (resumeRemote) {
      await this.runJob(entry, false);
      return null;
    }

    const snapshot = await this.inspectRemoteGrabState({
      jobId: entry.job.id, fallbackTitle: entry.job.title, asins: entry.job.asins,
      fallbackAuthors: entry.authors, absToken: entry.absToken,
    });
    if (!current() || this.manual?.scope() !== scope) return null;
    if (snapshot?.job.message === wrongBookMessage) throw new WrongBook(wrongBookMessage);
    if (snapshot && snapshot.job.status !== 'failed') {
      entry.tracking = snapshot.tracking;
      entry.authors = snapshot.authors;
      this.emit(entry, snapshot.job);
      if (snapshot.job.status !== 'ready') await this.runJob(entry, false);
    } else {
      await this.runJob(entry, true);
    }
    return null;
  }

  retryPersonalGrab(job: GrabJob, options: { absToken: string; onStart: (job: GrabJob) => void }): Promise<GrabJob | null> {
    if (!isPersonalGrab(job.id) || job.id !== personalGrabId(job) ||
        !this.personal?.canResume(job.id, this.personal.scope())) return Promise.resolve(null);
    return this.startPersonalGrab(job, job.title, null, options);
  }

  async restorePersonalGrab(job: GrabJob, absToken?: string): Promise<GrabJob | null> {
    if (!isPersonalGrab(job.id) || job.id !== personalGrabId(job)) return null;
    const scope = this.personal?.scope();
    if (job.status === 'failed') {
      if (!absToken || !scope) return job;
      const prior = this.personalFallback(job.id, scope);
      if (prior?.alternate_route !== 'spokarr' || prior.alternate_scope !== this.manual?.scope()) return job;
      const snapshot = await this.inspectRemoteGrabState({
        jobId: job.id, fallbackTitle: job.title, fallbackAuthors: [], asins: job.asins,
        absToken, tracking: { triggeredScan: true },
      }).catch(() => null);
      return snapshot?.job.status === 'ready' ? { ...job, ...snapshot.job } : job;
    }
    if (!scope || !this.personal?.canResume(job.id, scope)) {
      return { ...job, status: 'processing', libraryItemId: null, message: 'Local audiobook import is unavailable.' };
    }
    const alternate = this.personalFallback(job.id, scope);
    if (job.status === 'ready' && job.libraryItemId && absToken && alternate?.alternate_route !== 'spokarr' &&
        await this.verifyPersonalForListener(job, scope, alternate, absToken)) return job;
    return this.startPersonalGrab(job, job.title, null, { absToken, resumeRemote: true });
  }

  canAcquireTorbox(): boolean {
    return this.torbox?.isConfigured() ?? false;
  }

  async verifyAsinRecording(title: string, asins: string[]): Promise<DiscoveryCandidate | null> {
    return await this.loadVerifiedAsinRecording?.(title, asins.map((asin) => asin.toUpperCase())).catch(() => null) ?? null;
  }

  canAcquirePublicTorbox(): boolean {
    return this.publicTorbox?.isConfigured() ?? false;
  }

  private torboxFor(id: string): TorboxAccount | TorboxPublic | undefined {
    return isPublicTorboxGrab(id) ? this.publicTorbox : this.torbox;
  }

  private prepareTorboxRoute(
    recording: DiscoveryCandidate | null,
    asins: string[],
    source?: GrabJob['source'],
    existingOnly = false,
  ): ReturnType<GrabOrchestrator['selectTorboxRoute']> {
    const id = torboxGrabId(asins, source);
    const selecting = this.torboxSelections.get(id);
    if (selecting) return selecting;
    const selection = this.selectTorboxRoute(id, torboxGrabId(asins, source, true), recording, existingOnly)
      .finally(() => this.torboxSelections.delete(id));
    this.torboxSelections.set(id, selection);
    return selection;
  }

  private async selectTorboxRoute(
    accountId: string,
    publicId: string,
    recording: DiscoveryCandidate | null,
    existingOnly: boolean,
  ): Promise<{ id: string; scope: string; client: TorboxAccount | TorboxPublic } | 'unavailable' | null> {
    let selected = this.db?.prepare(
      'SELECT job_id, scope FROM torbox_recording_routes WHERE recording_id = ?',
    ).get(accountId);
    if (!selected) {
      // Legacy Saved jobs predate the route table. Resume their original route,
      // including failed jobs whose old submission may still exist.
      const previous = this.db?.prepare('SELECT DISTINCT grab_job_id FROM saved_books WHERE grab_job_id IN (?, ?)')
        .all(accountId, publicId) ?? [];
      if (previous.length > 1) return 'unavailable';
      const id = previous[0]?.grab_job_id;
      if (id === accountId || id === publicId) selected = { job_id: id, scope: this.torboxFor(id)?.scope() ?? '' };
    }
    if (selected) {
      const id = selected.job_id;
      if (id !== accountId && id !== publicId) return 'unavailable';
      const client = this.torboxFor(id);
      const scope = client?.scope();
      if (!client || !scope || scope !== selected.scope) return 'unavailable';
      // Account plans from before catalog verification need fresh evidence on Play.
      if (!client.canResume(id) && id === accountId && recording) {
        await this.torbox?.prepare(id, recording.book, recording.book.defaultEdition);
      }
      return client.canResume(id) ? { id, scope, client } : 'unavailable';
    }
    if (!recording || existingOnly) return null;
    const { book } = recording;

    // Public and account lookups receive canonical recording metadata only.
    // Validate the public indexer before permitting either prepared route to run.
    const edition = book.defaultEdition;
    const publicClient = this.publicTorbox;
    const account = this.torbox;
    const publicScope = publicClient?.scope();
    const accountScope = account?.scope();
    const lookup = publicClient?.isConfigured() ? await publicClient.prepare(publicId, book, edition) : 'missing';
    if (lookup === 'unavailable') return 'unavailable';
    if (lookup === 'matched' && !await publicClient!.recheckPublicRelease(publicId).then(() => true, () => false)) {
      return 'unavailable';
    }
    const accountMatched = this.sourceEnabled('account') && account?.isConfigured() && await account.prepare(accountId, book, edition);
    if (publicScope !== publicClient?.scope() || accountScope !== account?.scope()) return 'unavailable';
    const publicQuality = lookup === 'matched' ? publicClient!.releaseQuality(publicId) : null;
    const accountQuality = accountMatched ? account!.releaseQuality(accountId) : null;
    const profile = this.qualityProfile?.(accountId);
    const comparable = profile && publicQuality && accountQuality && {
      ...profile,
      rules: profile.rules.filter(({ id }) =>
        (id === 'bitrate' && Boolean(publicQuality.bitrateKbps && accountQuality.bitrateKbps)) ||
        (id === 'm4b' && Boolean(publicQuality.audioFormat && accountQuality.audioFormat))),
    };
    const preferAccount = comparable && compareQuality(accountQuality!, publicQuality!, comparable) < 0;
    const choosePublic = lookup === 'matched' && (!accountMatched || (publicClient!.firstPassEligible(publicId) && !preferAccount));
    const id = choosePublic ? publicId : accountId;
    const scope = choosePublic ? publicScope : accountScope;
    const client = choosePublic ? publicClient : account;
    if (!choosePublic && !accountMatched) return null;
    if (!client || !scope) return 'unavailable';
    this.db?.prepare(
      'INSERT OR IGNORE INTO torbox_recording_routes (recording_id, job_id, scope) VALUES (?, ?, ?)',
    ).run(accountId, id, scope);
    const pinned = this.db?.prepare('SELECT job_id, scope FROM torbox_recording_routes WHERE recording_id = ?').get(accountId);
    if (pinned && (pinned.job_id !== id || pinned.scope !== scope)) return 'unavailable';
    return { id, scope, client };
  }

  private startPreparedTorboxGrab(
    id: string,
    title: string,
    asins: string[],
    source: ExternalRecordingSource | undefined,
    options: PersonalGrabOptions,
  ): Promise<GrabJob> {
    return this.runTorboxGrab({
      id, title, asins, source, status: 'searching', progress: 0,
      message: 'Preparing the confirmed TorBox recording…', libraryItemId: null,
    }, options);
  }

  restoreTorboxGrab(job: GrabJob, absToken?: string): Promise<GrabJob | null> {
    if (!isTorboxGrab(job) || job.id !== torboxGrabId(job.asins, job.source, isPublicTorboxGrab(job.id))) return Promise.resolve(null);
    if (job.status === 'failed') return Promise.resolve(job);
    if (!this.torboxFor(job.id)?.canResume(job.id)) {
      return Promise.resolve({
        ...job, status: 'processing', libraryItemId: null,
        message: isPublicTorboxGrab(job.id) ? 'Public TorBox import is unavailable.' : 'TorBox account import is unavailable.',
      });
    }
    return this.runTorboxGrab(job, { absToken });
  }

  private async runTorboxGrab(
    input: GrabJob,
    options: { absToken?: string; onStart?: (job: GrabJob) => void },
  ): Promise<GrabJob> {
    const torbox = this.torboxFor(input.id)!;
    const scope = torbox.scope();
    const id = input.id;
    const existing = this.jobs.get(id);
    if (existing?.torboxScope === scope && existing.job.status !== 'failed') {
      await existing.failure;
      const visible = await this.forListener(existing.job, options.absToken);
      options.onStart?.(visible);
      return visible;
    }
    const job: GrabJob = { ...input, status: 'searching', progress: 0,
      message: 'Preparing the confirmed TorBox recording…', libraryItemId: null };
    const entry: InternalJob = {
      job, listeners: new Set(), running: true, authors: [], torboxScope: scope,
      tracking: { triggeredScan: false },
    };
    options.onStart?.(job);
    this.jobs.set(id, entry);
    const current = () => !this.closed && this.jobs.get(id) === entry;
    void torbox.acquire(id, (patch) => {
      if (current()) this.emit(entry, patch);
    }).then((libraryItemId) => {
      if (current()) this.emit(entry, { status: 'ready', progress: 100, message: null, libraryItemId });
    }, async (error) => {
      if (current()) await this.reportFailure(entry, {
        ...entry.job, status: 'failed', message: error instanceof AcquisitionError ? error.message : 'The TorBox recording could not be fully imported.',
      });
    }).finally(() => { entry.running = false; });
    return job;
  }

  async startManualGrab(
    source: ExternalRecordingSource,
    title: string,
    candidate: DiscoveryCandidate | null,
    options: { absToken?: string; onStart?: (job: GrabJob) => void } = {},
  ): Promise<GrabJob | null> {
    const manual = this.manual;
    if (!manual) return null;
    const id = manualGrabId(source);
    const scope = manual.scope();
    const existing = this.jobs.get(id);
    if (existing?.manualScope === scope && existing.job.status !== 'failed') {
      if (existing.failure) {
        await existing.failure;
        return this.startManualGrab(source, title, candidate, options);
      }
      if (options.absToken) existing.manualListenerTokens?.add(options.absToken);
      const visible = await this.forListener(existing.job, options.absToken);
      options.onStart?.(visible);
      return visible;
    }
    if (!candidate && !manual.canResume(id, scope)) return null;
    const explicit = candidate !== null;
    const compatible = !candidate || manual.prepare(id, scope, candidate);
    const job: GrabJob = {
      id, title, source, asins: [], status: 'searching', progress: 0,
      message: 'Searching for the selected recording…', libraryItemId: null,
    };
    const entry: InternalJob = {
      job, listeners: new Set(), running: true, authors: [], manualScope: scope,
      tracking: { triggeredScan: false },
      manualListenerTokens: new Set(options.absToken ? [options.absToken] : []),
    };
    options.onStart?.(job);
    this.jobs.set(id, entry);
    const stopped = () => this.closed || manual.scope() !== scope || this.jobs.get(id) !== entry;
    const operation = compatible
      ? manual.run(id, scope, () => entry.manualListenerTokens!, (patch) => {
        if (!stopped() && hasGrabChanged(entry.job, { ...entry.job, ...patch })) this.emit(entry, patch);
      }, stopped, this.pollIntervalMs, explicit)
      : Promise.reject(new Error('Insufficient recording evidence'));
    void operation.catch(async () => {
      if (stopped()) return;
      await this.reportFailure(entry, {
        ...entry.job, status: 'failed',
        message: 'A compatible copy of the selected recording could not be acquired.',
      });
    }).finally(() => { entry.running = false; });
    return job;
  }

  async startRecording(
    title: string,
    asins: string[],
    source: GrabJob['source'],
    verified: DiscoveryCandidate | null,
    options: PersonalGrabOptions,
  ): Promise<GrabJob | null> {
    const profileId = personalGrabId({asins, source});
    this.assignProfile?.(profileId, title, [profileId, torboxGrabId(asins, source), torboxGrabId(asins, source, true)]);
    const policy = this.qualityProfile?.(profileId);
    if (policy) {
      const edition = verified?.book.defaultEdition;
      const language = narrationLanguage(policy,edition?.title ?? title,edition?.language ?? verified?.language);
      this.noteLanguage?.(profileId,language.code,language.evidence);
      if (!language.eligible) {
        options.onExcludedLanguage?.(language.code);
        return null;
      }
    }
    if (source?.provider === 'librivox') {
      return this.sourceEnabled('librivox') && this.canAcquireLibrivox() ? this.startLibrivoxGrab(source, title, options) : null;
    }
    if (source && !isWorkRecording(source)) return null;
    const identity = { asins, source };
    const canUsePersonal = this.canAcquirePersonal(identity);
    const knownPersonalRecording = canUsePersonal && this.hasPersonalRecording(identity);
    if (knownPersonalRecording) return this.startPersonalGrab(identity, title, null, { ...options, allowCloudFallback: true });
    const route = await this.prepareTorboxRoute(verified, asins, source, canUsePersonal);
    if (route === 'unavailable') return null;
    if (route) return this.startPreparedTorboxGrab(route.id, verified?.book.defaultEdition.title ?? title, asins, source, options);
    if (canUsePersonal) {
      return verified ? this.startPersonalGrab(identity, title, verified, { ...options, allowCloudFallback: true }) : null;
    }
    if ((source && !verified) || !this.sourceEnabled('spokarr') || !this.canAcquireSpokarr?.()) return null;
    return source && verified
      ? this.startManualGrab(source, verified.book.defaultEdition.title, verified, options)
      : this.startGrab(title, asins, { ...options, authors: verified?.book.authors });
  }

  private async startGrab(
    title: string,
    asins: string[],
    options?: PersonalGrabOptions & { authors?: string[] }
  ): Promise<GrabJob> {
    const normalizedAsins = asins.map((a) => a.trim().toUpperCase());
    const key = normalizedAsins.join(',');
    const existingId = this.keyToJobId.get(key);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing && existing.job.status !== 'failed') {
        if (existing.failure) {
          await existing.failure;
          return this.startGrab(title, asins, options);
        }
        if (options?.absToken) existing.spokarrListenerTokens?.add(options.absToken);
        if (options?.authors?.length && existing.authors.length === 0) {
          existing.authors = options.authors;
        }
        const visible = existing.job.status === 'ready'
          ? await this.forListener(existing.job, options?.absToken) : existing.job;
        options?.onStart?.(visible);
        return visible;
      }
    }

    const id = makeGrabJobId(normalizedAsins);
    const entry: InternalJob = {
      job: {
        id,
        title,
        asins: normalizedAsins,
        status: 'searching',
        progress: 0,
        message: 'Searching for audiobook…',
        libraryItemId: null,
      },
      listeners: new Set(),
      running: true,
      spokarrListenerTokens: new Set(options?.absToken ? [options.absToken] : []),
      authors: options?.authors ?? [],
      tracking: { triggeredScan: false },
    };

    options?.onStart?.(entry.job);
    this.jobs.set(id, entry);
    this.keyToJobId.set(key, id);

    void this.runJob(entry, true);
    return entry.job;
  }

  /**
   * Resolves an in-memory job or statelessly rehydrates it from Spokarr/ABS
   * across server restarts using either a `grab-<ASIN>` ID or fallback `GrabJob`.
   */
  async resolveOrRehydrateJob(
    jobId: string,
    options?: {
      absToken?: string;
      fallbackGrab?: GrabJob | null;
      authors?: string[];
    }
  ): Promise<GrabJob | null> {
    const existing = this.jobs.get(jobId);
    if (existing && (isPersonalGrab(jobId) ? existing.personalScope === this.personal?.scope() : isTorboxGrab(existing.job)
      ? existing.torboxScope === this.torboxFor(jobId)?.scope()
      : !isWorkRecording(existing.job.source) || existing.manualScope === this.manual?.scope())) {
      if ((existing.job.source || isTorboxGrab(existing.job) || isPersonalGrab(jobId)) && options?.fallbackGrab?.id !== jobId) return null;
      if (existing.manualListenerTokens && options?.absToken) {
        existing.manualListenerTokens?.add(options.absToken);
      }
      if (options?.absToken) existing.spokarrListenerTokens?.add(options.absToken);
      if (options?.authors?.length && existing.authors.length === 0) {
        existing.authors = options.authors;
      }
      await existing.failure;
      if (isPersonalGrab(jobId) && existing.job.status === 'failed') {
        const recovered = await this.restorePersonalGrab(existing.job, options?.absToken);
        if (recovered?.status === 'ready' && this.jobs.get(jobId) === existing) {
          existing.failure = undefined;
          this.emit(existing, recovered);
          return recovered;
        }
      }
      return this.forListener(existing.job, options?.absToken);
    }

    const fallback = options?.fallbackGrab;
    if (fallback?.id === jobId && fallback.status === 'failed' && jobId.startsWith('grab-unavailable-')) {
      return fallback;
    }
    if (isPersonalGrab(jobId)) return fallback?.id === jobId ? this.restorePersonalGrab(fallback, options?.absToken) : null;
    if (fallback && fallback.id === jobId && isTorboxGrab(fallback)) return this.restoreTorboxGrab(fallback, options?.absToken);
    if (isWorkRecording(fallback?.source) && jobId === manualGrabId(fallback.source)) {
      if (fallback.status === 'failed') return fallback;
      return await this.startManualGrab(fallback.source, fallback.title, null, { absToken: options?.absToken }) ??
        { ...fallback, status: 'processing', message: 'Waiting for a playable audiobook in your library…', libraryItemId: null };
    }
    if (fallback?.source?.provider === 'librivox' &&
        /^\d{1,16}$/.test(fallback.source.recordingId) &&
        jobId === `grab-librivox-${fallback.source.recordingId}`) {
      if (fallback.status === 'failed') return fallback;
      if (!this.canAcquireLibrivox()) {
        return fallback.status === 'ready' ? this.forListener(fallback, options?.absToken)
          : { ...fallback, status: 'failed', message: 'LibriVox import is unavailable.' };
      }
      return this.startLibrivoxGrab(fallback.source, fallback.title, { absToken: options?.absToken });
    }

    const asins =
      parseGrabJobAsins(jobId) ??
      (options?.fallbackGrab?.asins?.length ? options.fallbackGrab.asins : null);
    if (!asins || asins.length === 0) {
      return null;
    }

    const snapshot = await this.inspectRemoteGrabState({
      jobId,
      fallbackTitle: options?.fallbackGrab?.title ?? 'Audiobook',
      asins,
      fallbackAuthors: options?.authors ?? [],
      absToken: options?.absToken,
    });
    if (!snapshot) {
      return null;
    }

    // Re-check map in case a concurrent caller populated it while awaiting
    const concurrent = this.jobs.get(jobId);
    if (concurrent) {
      await concurrent.failure;
      return this.forListener(concurrent.job, options?.absToken);
    }

    const key = asins.map((a) => a.toUpperCase()).join(',');
    const entry: InternalJob = {
      job: snapshot.job,
      listeners: new Set(),
      running: !isTerminalGrabStatus(snapshot.job.status),
      spokarrListenerTokens: new Set(options?.absToken ? [options.absToken] : []),
      authors: snapshot.authors,
      tracking: snapshot.tracking,
    };

    this.jobs.set(jobId, entry);
    this.keyToJobId.set(key, jobId);

    if (entry.job.status === 'failed') {
      await this.reportFailure(entry, snapshot.job);
    } else if (entry.running) {
      void this.runJob(entry, snapshot.tracking.missingMultipartRequests === true);
    }

    return this.forListener(entry.job, options?.absToken);
  }

  /** Reconciles Saved grabs against Spokarr and Audiobookshelf. */
  async reconcileSavedItems(
    items: SavedBook[],
    onUpdate: (book: CatalogBook, job: GrabJob) => void,
    absToken?: string
  ): Promise<void> {
    for (const item of items) {
      const grab = item.unstartedGrab;
      if (
        !grab || grab.status === 'queued' ||
        (grab.status === 'failed' &&
          grab.message !== LEGACY_GRAB_TIMEOUT_MESSAGE &&
          item.recordingRequest !== undefined && !isPersonalGrab(grab.id))
      ) {
        continue;
      }

      try {
        const resolved = await this.resolveOrRehydrateJob(grab.id, {
          absToken,
          fallbackGrab: grab,
          authors: item.book.authors,
        });
        if (resolved && hasGrabChanged(grab, resolved)) {
          onUpdate(item.book, resolved);
        }
      } catch {
        // Keep the saved status when the import cannot be checked.
      }
    }
  }

  private async inspectRemoteGrabState({
    jobId,
    fallbackTitle,
    asins,
    fallbackAuthors,
    absToken,
    tracking = { triggeredScan: false },
    publish = false,
  }: {
    jobId: string;
    fallbackTitle: string;
    asins: string[];
    fallbackAuthors: string[];
    absToken?: string;
    tracking?: RemoteGrabTracking;
    publish?: boolean;
  }): Promise<{
    job: GrabJob;
    authors: string[];
    tracking: RemoteGrabTracking;
    state: string;
  } | null> {
    let { triggeredScan } = tracking;
    const { primaryRequestId } = tracking;
    if (asins.length > 1) {
      return this.inspectMultipartGrab(jobId, fallbackTitle, asins, fallbackAuthors, tracking, publish, absToken);
    }

    const primaryAsin = asins[0];
    const bookInfo = await this.spokarr.getBook(primaryAsin);
    let req = bookInfo.request;
    if (req?.asin?.toUpperCase() !== primaryAsin) {
      const requests = await this.spokarr.getRequests();
      const requestId = bookInfo.status?.requestId ?? primaryRequestId;
      req = requests.find((request) => request.asin?.toUpperCase() === primaryAsin && request.id === requestId);
      if (!req && !bookInfo.status?.requestId) {
        req = requests.find((request) => request.asin?.toUpperCase() === primaryAsin);
      }
    }

    // During an auto-approved source search Spokarr exposes the request before assigning its status.
    const state = req?.status ?? bookInfo.status?.state ??
      (req?.id && req.asin?.toUpperCase() === primaryAsin ? 'searching' : undefined);
    if (!state) return null;

    const title = bookInfo.title?.trim() || fallbackTitle;
    const authors = bookInfo.authors?.length ? bookInfo.authors : fallbackAuthors;
    const snapshot = (
      status: GrabJob['status'],
      progress: number,
      message: string,
      libraryItemId: string | null = null
    ) => ({
      job: { id: jobId, title, asins, status, progress, message, libraryItemId },
      authors,
      tracking: {
        triggeredScan,
        primaryRequestId: req?.id ?? bookInfo.status?.requestId ?? primaryRequestId,
      },
      state,
    });

    const partProblem = partSequenceProblem([bookInfo], asins);
    if (partProblem) return snapshot('failed', 0, partProblem);

    if (failedPartStatus(state)) {
      return snapshot(
        'failed',
        0,
        `Couldn't find a playable copy of "${title}" right now.`
      );
    }

    const releaseWork = /^(.+?) by (.+?) \[(?:ENG|English) \/ /i.exec(req?.release?.title ?? '');
    if (releaseWork) {
      const listed = releaseWork[1].trim();
      const releaseTitleKey = (value: string) => normalizeKey(value.replace(/^the\s+/i, ''));
      const titles = [title, bookInfo.subtitle && title + ' ' + bookInfo.subtitle].filter(Boolean).map(t => releaseTitleKey(t!));
      const titleMatches = [listed, listed.split(/:\s+/)[0], listed.split(/\s+[-–—]\s+/).at(-1)!]
        .some(part => titles.includes(releaseTitleKey(part)));
      const authorKey = (name: string) => normalizeKey(name.replace(/^(sir|dame)\s+/i, ''));
      const credited = releaseWork[2].split(/,\s*|\s+(?:&|and)\s+/i).map(authorKey);
      if (!titleMatches || (authors.length && !authors.some(author => credited.includes(authorKey(author))))) {
        return snapshot('failed', 0, wrongBookMessage);
      }
    }

    const inImportStage =
      state === 'processing' ||
      state === 'available' ||
      bookInfo.status?.state === 'available';
    if (inImportStage) {
      if (absToken && !triggeredScan && !req?.absId && this.abs?.triggerScan) {
        triggeredScan = true;
        await this.abs.triggerScan(absToken);
      }
      if (req?.status === 'available' && req.id && absToken && this.abs) {
        const itemId = req.absId ?? await this.abs.findItemByAsinOrTitle(
          absToken, primaryAsin, title, authors, false,
        );
        if (itemId) {
          const manifest = await this.abs.getAudioManifest(absToken, itemId).catch(() => null);
          const playback = manifest?.session;
          const runtime = (bookInfo.minutes ?? 0) * 60;
          const sameWork = !!playback?.title && authors.length > 0 &&
            normalizeKey(stripReleaseNoise(playback.title)) === normalizeKey(stripReleaseNoise(title)) &&
            authors.every(author => playback.authors?.some(name => normalizeKey(name) === normalizeKey(author)));
          const exactIdentity = manifest?.asin?.toUpperCase() === primaryAsin || (req.absId === itemId && sameWork);
          if (manifest?.id === itemId && playback && exactIdentity &&
              (sameWork || castMatches(bookInfo.narrators ?? [], manifest.narrators ?? [])) &&
              (!runtime || Math.abs(playback.duration - runtime) <= Math.max(60, runtime * 0.03)) &&
              completeTimeline(playback, [bookInfo], false)) {
            return snapshot('ready', 100, 'Ready to play!', itemId);
          }
        }
      }
      return snapshot('processing', 100, 'Importing into your library…');
    }

    if (state === 'downloading') {
      const pct = Math.max(0, Math.min(100, Math.round(req?.progress ?? 0)));
      return snapshot(
        'downloading',
        pct,
        pct > 0 ? `Downloading (${pct}%)…` : 'Downloading…'
      );
    }

    return snapshot('searching', 0, 'Searching for audiobook…');
  }

  private async inspectMultipartGrab(
    jobId: string,
    title: string,
    asins: string[],
    authors: string[],
    tracking: RemoteGrabTracking,
    publish: boolean,
    absToken?: string,
  ) {
    const spokarr = this.multipart?.spokarr ?? this.spokarr;
    const books = await Promise.all(asins.map((asin) => spokarr.getBook(asin)));
    const partProblem = partSequenceProblem(books, asins);
    const requests = partProblem ? [] : await multipartRequests(spokarr, books, asins);

    const snapshot = (
      status: GrabJob['status'],
      progress: number,
      message: string,
      state = status as string,
      libraryItemId: string | null = null,
    ) => ({
      job: { id: jobId, title, asins, status, progress, message, libraryItemId },
      authors,
      tracking: {
        ...tracking,
        primaryRequestId: requests[0]?.id ?? tracking.primaryRequestId,
        missingMultipartRequests: requests.some((request) => !request),
      },
      state,
    });

    if (partProblem) return snapshot('failed', 0, partProblem, 'incomplete_edition');
    if (requests.every((request) => !request)) return null;

    const failedPart = requests.findIndex((request) => failedPartStatus(request?.status));
    if (failedPart !== -1) {
      return snapshot(
        'failed',
        0,
        `Couldn't find a playable copy of Part ${failedPart + 1} of ${asins.length}.`,
        requests[failedPart]?.status,
      );
    }

    if (!requests.every((request) => request?.status === 'available')) {
      const progress = Math.round(requests.reduce((sum, request) => {
        if (request?.status === 'available' || request?.status === 'processing') return sum + 100;
        return sum + Math.max(0, Math.min(100, request?.progress ?? 0));
      }, 0) / asins.length);
      if (requests.every((request) => request?.status === 'available' || request?.status === 'processing')) {
        return snapshot('processing', 100, 'Importing into your library…');
      }
      return progress > 0 || requests.some((request) => request?.status === 'downloading')
        ? snapshot('downloading', progress, `Downloading all parts (${progress}%)…`)
        : snapshot('searching', 0, 'Searching for all parts…');
    }

    if (this.multipart?.isConfigured()) {
      const parts = requests.flatMap<MultipartSource>((request) => request?.absId && request.id ? [{
        asin: request.asin, requestId: request.id, itemId: request.absId,
      }] : []);
      if (parts.length === asins.length) {
        const itemId = absToken
          ? await this.multipart.publisher.reconcile(parts, books, false, absToken) : null;
        if (itemId) return snapshot('ready', 100, 'Ready to play!', 'available', itemId);
        if (publish) void this.multipart.publisher.reconcile(parts, books, true);
      }
    }

    // Request IDs are the evidence of exact part identity. Spokarr's book availability
    // can be a title match, so it cannot prove every part belongs to the same item.
    const itemId = requests[0]?.absId;
    if (!this.multipart && itemId && requests.every((request) => request?.absId === itemId) && absToken && this.abs) {
      // Validate source order before presentation logic sorts the chapter picker.
      const playback = await this.abs.getAudioManifest(absToken, itemId).then(manifest => manifest.session).catch(() => null);
      if (playback && completeTimeline(playback, books)) {
        return snapshot('ready', 100, 'Ready to play!', 'available', itemId);
      }
    }
    return snapshot('processing', 100, 'Waiting for one complete audiobook in your library…');
  }

  private async runJob(
    entry: InternalJob,
    submitRequests: boolean
  ): Promise<void> {
    const primaryAsin = entry.job.asins[0];
    try {
      if (submitRequests) {
        const spokarr = entry.job.asins.length > 1 && this.multipart ? this.multipart.spokarr : this.spokarr;
        if (entry.job.asins.length > 1 && this.multipart && !this.multipart.isConfigured()) {
          await this.reportFailure(entry, {
            ...entry.job, status: 'failed', message: 'Multipart audiobook imports are unavailable right now.',
          });
          return;
        }
        const books = await Promise.all(entry.job.asins.map((asin) => spokarr.getBook(asin)));
        const partProblem = partSequenceProblem(books, books.length > 1 ? entry.job.asins : undefined);
        if (partProblem) {
          await this.reportFailure(entry, { ...entry.job, status: 'failed', message: partProblem });
          return;
        }
        let asinsToSubmit = entry.job.asins;
        if (entry.job.asins.length > 1) {
          const requests = await multipartRequests(spokarr, books, entry.job.asins);
          asinsToSubmit = entry.job.asins.filter((_, index) => {
            const request = requests[index];
            return !request || request.status === 'pending' || failedPartStatus(request.status);
          });
        }
        for (const asin of asinsToSubmit) {
          if (this.closed) return;
          const req = await spokarr.createAndApproveRequest(asin);
          if (asin === primaryAsin) entry.tracking.primaryRequestId = req.id;
        }
      }

      while (!this.closed) {
        const tokens = [...entry.spokarrListenerTokens ?? entry.manualListenerTokens ?? []];
        const inspect = (absToken?: string) => this.inspectRemoteGrabState({
          jobId: entry.job.id,
          fallbackTitle: entry.job.title,
          asins: entry.job.asins,
          fallbackAuthors: entry.authors,
          absToken,
          tracking: entry.tracking,
          publish: true,
        }).catch(() => null);
        let snapshot = await inspect(tokens[0]);
        for (const token of tokens.slice(1)) {
          if (snapshot?.job.status !== 'processing' && snapshot) break;
          if (snapshot) entry.tracking = snapshot.tracking;
          snapshot = await inspect(token) ?? snapshot;
        }
        if (this.closed) return;

        if (snapshot) {
          entry.authors = snapshot.authors;
          entry.tracking = snapshot.tracking;
          if (snapshot.job.status === 'failed') {
            if (entry.personalScope && snapshot.job.message === wrongBookMessage) throw new WrongBook(wrongBookMessage);
            await this.reportFailure(entry, snapshot.job);
            return;
          }
          if (hasGrabChanged(entry.job, snapshot.job)) {
            this.emit(entry, snapshot.job);
          }
          if (snapshot.job.status === 'ready') return;
        }

        if (entry.refreshRequested) {
          entry.refreshRequested = false;
          continue;
        }
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            entry.wakePoll = undefined;
            resolve();
          };
          const timer = setTimeout(wake, this.pollIntervalMs).unref();
          entry.wakePoll = wake;
        });
      }
    } catch (cause) {
      if (this.closed) return;
      if (cause instanceof WrongBook) throw cause;
      // The remote submission can finish after the client loses its response.
      // Reconcile the exact recording before marking an accepted request failed.
      if (submitRequests && !(cause instanceof SpokarrHttpError && [401, 403].includes(cause.status))) {
        const accepted = await this.inspectRemoteGrabState({
          jobId: entry.job.id, fallbackTitle: entry.job.title, asins: entry.job.asins,
          fallbackAuthors: entry.authors, absToken: entry.absToken, tracking: entry.tracking,
        }).catch(() => null);
        if (accepted?.job.status === 'failed') {
          if (entry.personalScope && accepted.job.message === wrongBookMessage) throw new WrongBook(wrongBookMessage);
          await this.reportFailure(entry, accepted.job);
          return;
        }
        if (accepted && ['downloaded', 'downloading', 'processing', 'available', 'approved', 'searching'].includes(accepted.state)) {
          entry.tracking = accepted.tracking;
          this.emit(entry, accepted.job);
          if (accepted.job.status !== 'ready') await this.runJob(entry, false);
          return;
        }
      }
      await this.reportFailure(entry, {
        ...entry.job,
        status: 'failed',
        message: 'Something went wrong starting this audiobook.',
      });
    } finally {
      entry.running = false;
    }
  }

  private async reportFailure(entry: InternalJob, job: GrabJob): Promise<void> {
    if (this.closed) return;
    entry.failure = (async () => {
      const failure = await this.captureFailure?.(job).catch(() => job) ?? job;
      if (this.closed) entry.job = failure;
      else this.emit(entry, failure);
    })();
    await entry.failure;
  }
}
