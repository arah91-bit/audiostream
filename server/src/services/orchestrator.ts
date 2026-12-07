import type { CatalogBook, GrabJob, PlaybackSession, SavedBook } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrBook, SpokarrClient, SpokarrRequest } from '../clients/spokarr.js';
import { extractPartInfo, normalizeKey, stripReleaseNoise } from './grouping.js';
import type { PushbulletAlerts } from './pushbullet.js';

const LEGACY_GRAB_TIMEOUT_MESSAGE =
  'This download is taking longer than expected. It will finish in the background.';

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

function partSequenceProblem(books: RemoteBook[]): string | null {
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

function completeTimeline(playback: PlaybackSession, books: RemoteBook[]): boolean {
  const { tracks, chapters, duration } = playback;
  if (!Number.isFinite(duration) || duration <= 0 || !tracks.length || !chapters.length) return false;

  // Catalog runtimes are rounded to minutes. For releases with runtimes, reject
  // a manifest that is shorter than the sum even after allowing for rounding.
  const minimumDuration = books.reduce((total, book) => total + Math.max(0, (book.minutes ?? 0) - 1) * 60, 0);
  if (duration < minimumDuration) return false;

  let nextOffset = 0;
  const trackFiles = new Set<string>();
  for (const [index, track] of tracks.entries()) {
    if (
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
      !Number.isFinite(chapter.start) || !Number.isFinite(chapter.end) ||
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
  failureAlert?: { title: string; body: string; deliveryKey: string };
  running: boolean;
  absToken?: string;
  authors: string[];
  tracking: RemoteGrabTracking;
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

  constructor(
    private readonly spokarr: SpokarrClient,
    private readonly alerts: PushbulletAlerts,
    private readonly pollIntervalMs = 2500,
    private readonly abs?: Pick<
      AbsClient,
      'triggerScan' | 'findItemByAsinOrTitle' | 'getDownloadSession'
    >
  ) {}

  close(): void {
    this.closed = true;
  }

  getJob(jobId: string): GrabJob | null {
    return this.jobs.get(jobId)?.job ?? null;
  }

  subscribe(jobId: string, listener: JobListener): () => void {
    const entry = this.jobs.get(jobId);
    if (!entry) {
      return () => {};
    }
    entry.listeners.add(listener);
    listener(entry.job);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  private emit(entry: InternalJob, patch: Partial<GrabJob>) {
    entry.job = { ...entry.job, ...patch };
    for (const listener of entry.listeners) {
      listener(entry.job);
    }
  }

  async startGrab(
    title: string,
    asins: string[],
    requestedByUsername: string,
    options?: { absToken?: string; authors?: string[] }
  ): Promise<GrabJob> {
    const normalizedAsins = asins.map((a) => a.trim().toUpperCase());
    const key = normalizedAsins.join(',');
    const existingId = this.keyToJobId.get(key);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing && existing.job.status !== 'failed') {
        if (options?.absToken && !existing.absToken) {
          existing.absToken = options.absToken;
        }
        if (options?.authors?.length && existing.authors.length === 0) {
          existing.authors = options.authors;
        }
        return existing.job;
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
      absToken: options?.absToken,
      authors: options?.authors ?? [],
      tracking: { triggeredScan: false },
    };

    this.jobs.set(id, entry);
    this.keyToJobId.set(key, id);

    void this.runJob(entry, requestedByUsername, true);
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
    if (existing) {
      if (options?.absToken && !existing.absToken) {
        existing.absToken = options.absToken;
      }
      if (options?.authors?.length && existing.authors.length === 0) {
        existing.authors = options.authors;
      }
      await this.deliverFailureAlert(existing);
      return existing.job;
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
      await this.deliverFailureAlert(concurrent);
      return concurrent.job;
    }

    const key = asins.map((a) => a.toUpperCase()).join(',');
    const entry: InternalJob = {
      job: snapshot.job,
      listeners: new Set(),
      running: !isTerminalGrabStatus(snapshot.job.status),
      absToken: options?.absToken,
      authors: snapshot.authors,
      tracking: snapshot.tracking,
    };

    this.jobs.set(jobId, entry);
    this.keyToJobId.set(key, jobId);

    if (entry.job.status === 'failed') {
      await this.reportRemoteFailure(entry, snapshot.job, snapshot.state);
    } else if (entry.running) {
      void this.runJob(entry, undefined, snapshot.tracking.missingMultipartRequests === true);
    }

    return entry.job;
  }

  /**
   * Reconciles Saved grabs against Spokarr/ABS and retries undelivered failure alerts.
   */
  async reconcileSavedItems(
    items: SavedBook[],
    onUpdate: (book: CatalogBook, job: GrabJob) => void,
    absToken?: string
  ): Promise<void> {
    for (const item of items) {
      const grab = item.unstartedGrab;
      if (
        !grab ||
        (grab.status === 'ready' && grab.asins.length < 2) ||
        (grab.status === 'failed' &&
          grab.message !== LEGACY_GRAB_TIMEOUT_MESSAGE &&
          !this.alerts.enabled)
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
  }: {
    jobId: string;
    fallbackTitle: string;
    asins: string[];
    fallbackAuthors: string[];
    absToken?: string;
    tracking?: RemoteGrabTracking;
  }): Promise<{
    job: GrabJob;
    authors: string[];
    tracking: RemoteGrabTracking;
    state: string;
  } | null> {
    let { triggeredScan } = tracking;
    const { primaryRequestId } = tracking;
    if (asins.length > 1) {
      return this.inspectMultipartGrab(jobId, fallbackTitle, asins, fallbackAuthors, tracking, absToken);
    }

    const primaryAsin = asins[0];
    const bookInfo = await this.spokarr.getBook(primaryAsin);
    let req = bookInfo.request;
    if (!req) {
      const requests = await this.spokarr.getRequests();
      const requestId = bookInfo.status?.requestId ?? primaryRequestId;
      req = requests.find((request) => request.id === requestId);
      if (!req && !bookInfo.status?.requestId) {
        req = requests.find((request) => request.asin === primaryAsin);
      }
    }

    const state = req?.status ?? bookInfo.status?.state;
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

    const partProblem = partSequenceProblem([bookInfo]);
    if (partProblem) return snapshot('failed', 0, partProblem);

    if (failedPartStatus(state)) {
      return snapshot(
        'failed',
        0,
        `Couldn't find a playable copy of "${title}" right now.`
      );
    }

    const inImportStage =
      state === 'processing' ||
      state === 'available' ||
      bookInfo.status?.state === 'available';
    if (inImportStage) {
      let absId = bookInfo.status?.absId ?? req?.absId;
      if (!absId && absToken) {
        if (!triggeredScan && this.abs?.triggerScan) {
          triggeredScan = true;
          await this.abs.triggerScan(absToken);
        }
        if (this.abs?.findItemByAsinOrTitle) {
          absId = await this.abs.findItemByAsinOrTitle(
            absToken,
            primaryAsin,
            title,
            authors,
            false
          );
        }
      }
      return absId
        ? snapshot('ready', 100, 'Ready to play!', absId)
        : snapshot('processing', 100, 'Importing into your library…');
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
    absToken?: string,
  ) {
    const books = await Promise.all(asins.map((asin) => this.spokarr.getBook(asin)));
    const partProblem = partSequenceProblem(books);
    const requests = partProblem ? [] : await multipartRequests(this.spokarr, books, asins);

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

    // Request IDs are the evidence of exact part identity. Spokarr's book availability
    // can be a title match, so it cannot prove every part belongs to the same item.
    const itemId = requests[0]?.absId;
    if (itemId && requests.every((request) => request?.absId === itemId) && absToken && this.abs) {
      const playback = await this.abs.getDownloadSession(absToken, itemId).catch(() => null);
      if (playback && completeTimeline(playback, books)) {
        return snapshot('ready', 100, 'Ready to play!', 'available', itemId);
      }
    }
    return snapshot('processing', 100, 'Waiting for one complete audiobook in your library…');
  }

  private async runJob(
    entry: InternalJob,
    requestedByUsername: string | undefined,
    submitRequests: boolean
  ): Promise<void> {
    const primaryAsin = entry.job.asins[0];
    try {
      if (submitRequests) {
        let asinsToSubmit = entry.job.asins;
        if (entry.job.asins.length > 1) {
          const books = await Promise.all(entry.job.asins.map((asin) => this.spokarr.getBook(asin)));
          const partProblem = partSequenceProblem(books);
          if (partProblem) {
            this.emit(entry, { status: 'failed', message: partProblem });
            return;
          }
          const requests = await multipartRequests(this.spokarr, books, entry.job.asins);
          asinsToSubmit = entry.job.asins.filter((_, index) => {
            const request = requests[index];
            return !request || request.status === 'pending' || failedPartStatus(request.status);
          });
        }
        for (const asin of asinsToSubmit) {
          if (this.closed) return;
          const req = await this.spokarr.createAndApproveRequest(asin);
          if (asin === primaryAsin) entry.tracking.primaryRequestId = req.id;
        }
      }

      while (!this.closed) {
        const snapshot = await this.inspectRemoteGrabState({
          jobId: entry.job.id,
          fallbackTitle: entry.job.title,
          asins: entry.job.asins,
          fallbackAuthors: entry.authors,
          absToken: entry.absToken,
          tracking: entry.tracking,
        }).catch(() => null);
        if (this.closed) return;

        if (snapshot) {
          entry.authors = snapshot.authors;
          entry.tracking = snapshot.tracking;
          if (snapshot.job.status === 'failed') {
            await this.reportRemoteFailure(
              entry,
              snapshot.job,
              snapshot.state,
              requestedByUsername
            );
            return;
          }
          if (hasGrabChanged(entry.job, snapshot.job)) {
            this.emit(entry, snapshot.job);
          }
          if (snapshot.job.status === 'ready') return;
        }

        await new Promise<void>((resolve) => {
          setTimeout(resolve, this.pollIntervalMs).unref();
        });
      }
    } catch (err) {
      if (this.closed) return;
      this.emit(entry, {
        status: 'failed',
        message: 'Something went wrong starting this audiobook.',
      });
      await this.reportGrabError(entry.job.title, primaryAsin, requestedByUsername, err);
    } finally {
      entry.running = false;
    }
  }

  private async reportGrabError(
    title: string,
    asin: string,
    requestedByUsername: string | undefined,
    error: unknown
  ): Promise<void> {
    const errMsg = error instanceof Error ? error.message : String(error);
    const requester = requestedByUsername ? ` for "${requestedByUsername}"` : '';
    await this.alerts.send(
      `AudioStream Grab Error: ${title}`,
      `Error grabbing "${title}" (ASIN: ${asin})${requester}: ${errMsg}`
    );
  }

  private async reportRemoteFailure(
    entry: InternalJob,
    job: GrabJob,
    state: string,
    requestedByUsername?: string
  ): Promise<void> {
    const requester = requestedByUsername ? ` requested by "${requestedByUsername}"` : '';
    entry.failureAlert = {
      title: `AudioStream Grab Failed: ${job.title}`,
      body: `Spokarr reported "${state}" for "${job.title}" (ASIN: ${job.asins[0]})${requester}. Please check manually.`,
      // A status without a request ID can only be deduplicated by primary ASIN.
      deliveryKey: JSON.stringify([job.asins[0], entry.tracking.primaryRequestId ?? null]),
    };
    this.emit(entry, job);
    await this.deliverFailureAlert(entry);
  }

  private async deliverFailureAlert(entry: InternalJob): Promise<void> {
    const alert = entry.failureAlert;
    if (alert) {
      await this.alerts.send(alert.title, alert.body, alert.deliveryKey);
    }
  }
}
