import type { CatalogBook, GrabJob, SavedBook } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { PushbulletAlerts } from './pushbullet.js';

const LEGACY_GRAB_TIMEOUT_MESSAGE =
  'This download is taking longer than expected. It will finish in the background.';

type JobListener = (job: GrabJob) => void;

interface InternalJob {
  job: GrabJob;
  listeners: Set<JobListener>;
  failureAlert?: { title: string; body: string; deliveryKey: string };
  running: boolean;
  absToken?: string;
  authors: string[];
  triggeredIncrementalScan: boolean;
  primaryRequestId?: string;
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
      'triggerScan' | 'findItemByAsinOrTitle'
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
      triggeredIncrementalScan: false,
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

    const snapshot = await this.inspectRemoteGrabState(
      jobId,
      options?.fallbackGrab?.title ?? 'Audiobook',
      asins,
      options?.authors ?? [],
      options?.absToken
    );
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
      triggeredIncrementalScan: snapshot.triggeredScan,
      primaryRequestId: snapshot.primaryRequestId,
    };

    this.jobs.set(jobId, entry);
    this.keyToJobId.set(key, jobId);

    if (entry.job.status === 'failed') {
      await this.reportRemoteFailure(entry, snapshot.job, snapshot.state);
    } else if (entry.running) {
      void this.runJob(entry, undefined, false);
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
        grab.status === 'ready' ||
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

  private async inspectRemoteGrabState(
    jobId: string,
    fallbackTitle: string,
    asins: string[],
    fallbackAuthors: string[],
    absToken?: string,
    triggeredScan = false,
    primaryRequestId?: string
  ): Promise<{
    job: GrabJob;
    authors: string[];
    triggeredScan: boolean;
    state: string;
    primaryRequestId?: string;
  } | null> {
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
      triggeredScan,
      state,
      primaryRequestId: req?.id ?? bookInfo.status?.requestId ?? primaryRequestId,
    });

    if (state === 'not_found' || state === 'failed' || state === 'declined') {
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
            asins.length > 1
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

  private async runJob(
    entry: InternalJob,
    requestedByUsername: string | undefined,
    submitRequests: boolean
  ): Promise<void> {
    const primaryAsin = entry.job.asins[0];
    try {
      if (submitRequests) {
        // Submit and approve Part 1 first, followed by the remaining parts.
        for (const asin of entry.job.asins) {
          const req = await this.spokarr.createAndApproveRequest(asin);
          if (asin === primaryAsin) entry.primaryRequestId = req.id;
        }
      }

      while (!this.closed) {
        const snapshot = await this.inspectRemoteGrabState(
          entry.job.id,
          entry.job.title,
          entry.job.asins,
          entry.authors,
          entry.absToken,
          entry.triggeredIncrementalScan,
          entry.primaryRequestId
        ).catch(() => null);
        if (this.closed) return;

        if (snapshot) {
          entry.authors = snapshot.authors;
          entry.triggeredIncrementalScan = snapshot.triggeredScan;
          entry.primaryRequestId = snapshot.primaryRequestId;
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
      const errMsg = err instanceof Error ? err.message : String(err);
      this.emit(entry, {
        status: 'failed',
        message: 'Something went wrong starting this audiobook.',
      });
      const requester = requestedByUsername ? ` for "${requestedByUsername}"` : '';
      await this.alerts.send(
        `AudioStream Grab Error: ${entry.job.title}`,
        `Error grabbing "${entry.job.title}" (ASIN: ${primaryAsin})${requester}: ${errMsg}`
      );
    } finally {
      entry.running = false;
    }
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
      deliveryKey: JSON.stringify([job.asins[0], entry.primaryRequestId ?? null]),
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
