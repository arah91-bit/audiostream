import type { CatalogBook, GrabJob, SavedBook } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient, SpokarrRequest } from '../clients/spokarr.js';
import { sendPushbulletAlert } from './pushbullet.js';

type JobListener = (job: GrabJob) => void;

interface InternalJob {
  job: GrabJob;
  listeners: Set<JobListener>;
  notifiedFailure: boolean;
  running: boolean;
  absToken?: string;
  authors: string[];
  triggeredIncrementalScan: boolean;
  refreshRequested?: boolean;
  wakePoll?: () => void;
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

export class GrabOrchestrator {
  private jobs = new Map<string, Map<string, InternalJob>>();
  private seriesQueues = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(
    private readonly spokarr: SpokarrClient,
    private readonly pushbulletApiKey: string,
    private readonly pollIntervalMs = 2500,
    private readonly abs?: Pick<
      AbsClient,
      'triggerScan' | 'findItemByAsinOrTitle'
    >
  ) {}

  private jobsFor(userId: string): Map<string, InternalJob> {
    let jobs = this.jobs.get(userId);
    if (!jobs) {
      jobs = new Map();
      this.jobs.set(userId, jobs);
    }
    return jobs;
  }

  libraryChanged(userId: string, absToken: string): void {
    const jobs = this.jobs.get(userId);
    if (!jobs) return;
    for (const entry of jobs.values()) {
      if (!entry.running || isTerminalGrabStatus(entry.job.status)) continue;
      entry.absToken = absToken;
      entry.refreshRequested = true;
      if (entry.job.status === 'processing') entry.wakePoll?.();
    }
  }

  close(): void {
    this.stopped = true;
    for (const jobs of this.jobs.values()) {
      for (const entry of jobs.values()) entry.wakePoll?.();
    }
    this.jobs.clear();
    this.seriesQueues.clear();
  }

  subscribe(userId: string, jobId: string, listener: JobListener): () => void {
    const entry = this.jobs.get(userId)?.get(jobId);
    if (!entry) {
      return () => {};
    }
    entry.listeners.add(listener);
    listener(entry.job);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  trackSavedGrab(userId: string, jobId: string, onUpdate: JobListener): void {
    let finished = false;
    let unsubscribe: (() => void) | undefined;
    unsubscribe = this.subscribe(userId, jobId, (updated) => {
      try {
        onUpdate(updated);
        finished = isTerminalGrabStatus(updated.status);
      } catch {
        finished = true;
      }
      if (finished) unsubscribe?.();
    });
    if (finished) unsubscribe();
  }

  private emit(entry: InternalJob, patch: Partial<GrabJob>) {
    entry.job = { ...entry.job, ...patch };
    for (const listener of entry.listeners) {
      listener(entry.job);
    }
  }

  startGrab(
    title: string,
    asins: string[],
    requestedByUsername: string,
    options: { userId: string; absToken?: string; authors?: string[]; seriesGrabOrder?: number }
  ): GrabJob {
    const normalizedAsins = asins.map((a) => a.trim().toUpperCase());
    const jobs = this.jobsFor(options.userId);
    const id = makeGrabJobId(normalizedAsins);
    const existing = jobs.get(id);
    if (existing && existing.job.status !== 'failed') {
      if (options.absToken && !existing.absToken) existing.absToken = options.absToken;
      if (options.authors?.length && existing.authors.length === 0) existing.authors = options.authors;
      return existing.job;
    }

    const seriesGrabOrder = options.seriesGrabOrder;
    const queued = seriesGrabOrder !== undefined;
    const entry: InternalJob = {
      job: {
        id,
        title,
        asins: normalizedAsins,
        status: queued ? 'queued' : 'searching',
        progress: 0,
        message: queued ? 'Queued' : 'Searching for audiobook…',
        libraryItemId: null,
        ...(queued ? { seriesGrabOrder } : {}),
      },
      listeners: new Set(),
      notifiedFailure: false,
      running: !queued,
      absToken: options.absToken,
      authors: options.authors ?? [],
      triggeredIncrementalScan: false,
    };

    jobs.set(id, entry);

    if (queued) {
      const userId = options.userId;
      const previous = this.seriesQueues.get(userId) ?? Promise.resolve();
      const next = previous.then(async () => {
        if (this.stopped) return;
        entry.running = true;
        this.emit(entry, { status: 'searching', message: 'Searching for audiobook…' });
        await this.runJob(entry, requestedByUsername, true);
      });
      this.seriesQueues.set(userId, next);
      void next.then(() => {
        if (this.seriesQueues.get(userId) === next) this.seriesQueues.delete(userId);
      });
    } else {
      void this.runJob(entry, requestedByUsername, true);
    }
    return entry.job;
  }

  restoreSeriesGrabs(
    items: SavedBook[],
    onUpdate: (book: CatalogBook, job: GrabJob) => SavedBook,
    userId: string,
    absToken?: string,
    username = 'rehydrated'
  ): void {
    const pending = items.flatMap(({ book, unstartedGrab: job }) =>
      job?.seriesGrabOrder !== undefined && !isTerminalGrabStatus(job.status)
        ? [{ book, job, order: job.seriesGrabOrder }]
        : []
    ).sort((a, b) => a.order - b.order);

    for (const { book, job, order } of pending) {
      if (this.jobs.get(userId)?.has(job.id)) continue;
      const restored = this.startGrab(job.title, job.asins, username, {
        userId, absToken, authors: book.authors, seriesGrabOrder: order,
      });
      this.trackSavedGrab(userId, restored.id, (updated) => onUpdate(book, updated));
    }
  }

  /**
   * Resolves an in-memory job or statelessly rehydrates it from Spokarr/ABS
   * across server restarts using either a `grab-<ASIN>` ID or fallback `GrabJob`.
   */
  async resolveOrRehydrateJob(
    jobId: string,
    options: {
      userId: string;
      absToken?: string;
      fallbackGrab?: GrabJob | null;
      authors?: string[];
      requestedByUsername?: string;
    }
  ): Promise<GrabJob | null> {
    const jobs = this.jobsFor(options.userId);
    const existing = jobs.get(jobId);
    if (existing) {
      if (options.absToken && !existing.absToken) {
        existing.absToken = options.absToken;
      }
      if (options.authors?.length && existing.authors.length === 0) {
        existing.authors = options.authors;
      }
      return existing.job;
    }

    const asins =
      parseGrabJobAsins(jobId) ??
      (options.fallbackGrab?.asins?.length ? options.fallbackGrab.asins : null);
    if (!asins || asins.length === 0) {
      return null;
    }

    const snapshot = await this.inspectRemoteGrabState(
      jobId,
      options.fallbackGrab?.title ?? 'Audiobook',
      asins,
      options.authors ?? [],
      options.absToken
    );
    if (!snapshot) {
      return null;
    }

    // Re-check map in case a concurrent caller populated it while awaiting
    const concurrent = jobs.get(jobId);
    if (concurrent) {
      return concurrent.job;
    }

    const entry: InternalJob = {
      job: snapshot.job,
      listeners: new Set(),
      notifiedFailure: snapshot.job.status === 'failed',
      running: !isTerminalGrabStatus(snapshot.job.status),
      absToken: options.absToken,
      authors: snapshot.authors,
      triggeredIncrementalScan: snapshot.triggeredScan,
    };

    jobs.set(jobId, entry);

    if (entry.running) {
      void this.runJob(
        entry,
        options.requestedByUsername ?? 'rehydrated',
        false
      );
    }

    return entry.job;
  }

  /**
   * Reconciles any non-terminal `unstartedGrab` entries in a user's Saved list
   * against Spokarr/ABS so completed imports flip to `ready` immediately.
   */
  async reconcileSavedItems(
    items: SavedBook[],
    onUpdate: (book: CatalogBook, job: GrabJob) => SavedBook,
    userId: string,
    absToken?: string
  ): Promise<SavedBook[]> {
    const hasPending = items.some(
      (item) =>
        item.unstartedGrab !== null &&
        !isTerminalGrabStatus(item.unstartedGrab.status)
    );
    if (!hasPending) {
      return items;
    }

    this.restoreSeriesGrabs(items, onUpdate, userId, absToken);
    const next: SavedBook[] = [];
    for (const item of items) {
      const grab = item.unstartedGrab;
      if (!grab || isTerminalGrabStatus(grab.status)) {
        next.push(item);
        continue;
      }

      try {
        const resolved = await this.resolveOrRehydrateJob(grab.id, {
          userId,
          absToken,
          fallbackGrab: grab,
          authors: item.book.authors,
        });
        if (
          resolved &&
          (resolved.status !== grab.status ||
            resolved.progress !== grab.progress ||
            resolved.libraryItemId !== grab.libraryItemId)
        ) {
          next.push(onUpdate(item.book, resolved));
        } else {
          next.push(item);
        }
      } catch {
        next.push(item);
      }
    }
    return next;
  }

  private async inspectRemoteGrabState(
    jobId: string,
    fallbackTitle: string,
    asins: string[],
    fallbackAuthors: string[],
    absToken?: string
  ): Promise<{
    job: GrabJob;
    authors: string[];
    triggeredScan: boolean;
  } | null> {
    const primaryAsin = asins[0];
    const bookInfo = await this.spokarr.getBook(primaryAsin);
    const req =
      bookInfo.request ??
      (await this.spokarr.getRequests()).find((r) => r.asin === primaryAsin);

    const state = req?.status ?? bookInfo.status?.state;
    if (!req && !state) {
      return null;
    }

    const title = bookInfo.title?.trim() || fallbackTitle;
    const authors =
      bookInfo.authors && bookInfo.authors.length > 0
        ? bookInfo.authors
        : fallbackAuthors;

    let absId = bookInfo.status?.absId ?? req?.absId ?? null;
    let triggeredScan = false;

    if (
      !absId &&
      absToken &&
      (state === 'processing' ||
        state === 'available' ||
        bookInfo.status?.state === 'available')
    ) {
      if (state === 'processing' && this.abs?.triggerScan) {
        triggeredScan = true;
        await this.abs.triggerScan(absToken);
      }
      if (this.abs?.findItemByAsinOrTitle) {
        absId = await this.abs.findItemByAsinOrTitle(
          absToken,
          primaryAsin,
          title,
          authors
        );
      }
    }

    if (
      absId &&
      (state === 'available' ||
        bookInfo.status?.state === 'available' ||
        state === 'processing')
    ) {
      return {
        job: {
          id: jobId,
          title,
          asins,
          status: 'ready',
          progress: 100,
          message: 'Ready to play!',
          libraryItemId: absId,
        },
        authors,
        triggeredScan,
      };
    }

    if (state === 'not_found' || state === 'failed' || state === 'declined') {
      return {
        job: {
          id: jobId,
          title,
          asins,
          status: 'failed',
          progress: 0,
          message: `Couldn't find a playable copy of "${title}" right now.`,
          libraryItemId: null,
        },
        authors,
        triggeredScan,
      };
    }

    if (
      state === 'processing' ||
      state === 'available' ||
      bookInfo.status?.state === 'available'
    ) {
      return {
        job: {
          id: jobId,
          title,
          asins,
          status: 'processing',
          progress: 100,
          message: 'Importing into your library…',
          libraryItemId: null,
        },
        authors,
        triggeredScan,
      };
    }

    if (state === 'downloading') {
      const pct = Math.max(0, Math.min(100, Math.round(req?.progress ?? 0)));
      return {
        job: {
          id: jobId,
          title,
          asins,
          status: 'downloading',
          progress: pct,
          message: pct > 0 ? `Downloading (${pct}%)…` : 'Downloading…',
          libraryItemId: null,
        },
        authors,
        triggeredScan,
      };
    }

    return {
      job: {
        id: jobId,
        title,
        asins,
        status: 'searching',
        progress: 0,
        message: 'Searching for audiobook…',
        libraryItemId: null,
      },
      authors,
      triggeredScan,
    };
  }

  private async runJob(
    entry: InternalJob,
    requestedByUsername: string,
    submitRequests: boolean
  ): Promise<void> {
    const primaryAsin = entry.job.asins[0];
    try {
      let primaryReqId: string | undefined;
      if (submitRequests) {
        // Submit & auto-approve all ASINs (Part 1 first, then remaining GA parts).
        const requests: SpokarrRequest[] = [];
        for (const asin of entry.job.asins) {
          const req = await this.spokarr.createAndApproveRequest(asin);
          requests.push(req);
        }
        primaryReqId = requests[0]?.id;
      }

      const startedAt = Date.now();
      const maxWaitMs = 15 * 60 * 1000;

      while (!this.stopped && Date.now() - startedAt < maxWaitMs) {
        entry.refreshRequested = false;
        const bookInfo = await this.spokarr.getBook(primaryAsin);
        if (bookInfo.authors?.length && entry.authors.length === 0) {
          entry.authors = bookInfo.authors;
        }
        const req =
          bookInfo.request ??
          (await this.spokarr.getRequests()).find(
            (r) =>
              (primaryReqId && r.id === primaryReqId) || r.asin === primaryAsin
          );

        let absId = bookInfo.status?.absId ?? req?.absId ?? null;
        const state = req?.status ?? bookInfo.status?.state;
        const inImportStage =
          state === 'processing' ||
          state === 'available' ||
          bookInfo.status?.state === 'available';

        if (!absId && inImportStage && entry.absToken) {
          if (!entry.triggeredIncrementalScan && this.abs?.triggerScan) {
            entry.triggeredIncrementalScan = true;
            await this.abs.triggerScan(entry.absToken);
          }
          if (this.abs?.findItemByAsinOrTitle) {
            absId = await this.abs.findItemByAsinOrTitle(
              entry.absToken,
              primaryAsin,
              entry.job.title,
              entry.authors
            );
          }
        }

        if (this.stopped) return;
        if (inImportStage && absId) {
          this.emit(entry, {
            status: 'ready',
            progress: 100,
            message: 'Ready to play!',
            libraryItemId: absId,
          });
          return;
        }

        if (
          state === 'not_found' ||
          state === 'failed' ||
          state === 'declined'
        ) {
          await this.failJob(
            entry,
            `Couldn't find a playable copy of "${entry.job.title}" right now.`,
            `AudioStream Grab Failed: ${entry.job.title}`,
            `User "${requestedByUsername}" tried to play "${entry.job.title}" (ASIN: ${primaryAsin}), but Spokarr reported "${state}". Please check manually.`
          );
          return;
        }

        if (inImportStage) {
          this.emit(entry, {
            status: 'processing',
            progress: 100,
            message: 'Importing into your library…',
          });
        } else if (state === 'downloading') {
          const pct = Math.max(
            0,
            Math.min(100, Math.round(req?.progress ?? 0))
          );
          this.emit(entry, {
            status: 'downloading',
            progress: pct,
            message: pct > 0 ? `Downloading (${pct}%)…` : 'Downloading…',
          });
        } else {
          this.emit(entry, {
            status: 'searching',
            progress: 0,
            message: 'Searching for audiobook…',
          });
        }

        if (inImportStage && entry.refreshRequested) continue;
        await new Promise<void>((resolve) => {
          const resume = () => {
            clearTimeout(timer);
            entry.wakePoll = undefined;
            resolve();
          };
          const timer = setTimeout(resume, this.pollIntervalMs);
          timer.unref();
          entry.wakePoll = resume;
        });
      }

      if (this.stopped) return;
      await this.failJob(
        entry,
        'This download is taking longer than expected. It will finish in the background.',
        `AudioStream Grab Timed Out: ${entry.job.title}`,
        `Grab for "${entry.job.title}" (ASIN: ${primaryAsin}) by "${requestedByUsername}" exceeded 15 minutes in AudioStream.`
      );
    } catch (err) {
      if (this.stopped) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.failJob(
        entry,
        'Something went wrong starting this audiobook.',
        `AudioStream Grab Error: ${entry.job.title}`,
        `Error grabbing "${entry.job.title}" (ASIN: ${primaryAsin}) for "${requestedByUsername}": ${errMsg}`
      );
    } finally {
      entry.running = false;
    }
  }

  private async failJob(
    entry: InternalJob,
    userMessage: string,
    alertTitle: string,
    alertBody: string
  ): Promise<void> {
    this.emit(entry, {
      status: 'failed',
      message: userMessage,
    });
    if (!entry.notifiedFailure) {
      entry.notifiedFailure = true;
      await sendPushbulletAlert(this.pushbulletApiKey, alertTitle, alertBody);
    }
  }
}
