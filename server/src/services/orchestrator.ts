import crypto from 'node:crypto';
import type { GrabJob } from '@audiostream/shared';
import type { SpokarrClient, SpokarrRequest } from '../clients/spokarr.js';
import { sendPushbulletAlert } from './pushbullet.js';

type JobListener = (job: GrabJob) => void;

interface InternalJob {
  job: GrabJob;
  listeners: Set<JobListener>;
  notifiedFailure: boolean;
}

export class GrabOrchestrator {
  private jobs = new Map<string, InternalJob>();
  private keyToJobId = new Map<string, string>();

  constructor(
    private readonly spokarr: SpokarrClient,
    private readonly pushbulletApiKey: string,
    private readonly pollIntervalMs = 2500
  ) {}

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
    requestedByUsername: string
  ): Promise<GrabJob> {
    const key = asins.join(',');
    const existingId = this.keyToJobId.get(key);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing && existing.job.status !== 'failed') {
        return existing.job;
      }
    }

    const id = crypto.randomUUID();
    const entry: InternalJob = {
      job: {
        id,
        title,
        asins,
        status: 'searching',
        progress: 0,
        message: 'Searching for audiobook…',
        libraryItemId: null,
      },
      listeners: new Set(),
      notifiedFailure: false,
    };

    this.jobs.set(id, entry);
    this.keyToJobId.set(key, id);

    void this.runJob(entry, requestedByUsername);
    return entry.job;
  }

  private async runJob(
    entry: InternalJob,
    requestedByUsername: string
  ): Promise<void> {
    const primaryAsin = entry.job.asins[0];
    try {
      // Submit & auto-approve all ASINs (Part 1 first, then remaining GA parts).
      const requests: SpokarrRequest[] = [];
      for (const asin of entry.job.asins) {
        const req = await this.spokarr.createAndApproveRequest(asin);
        requests.push(req);
      }

      const primaryReqId = requests[0]?.id;
      const startedAt = Date.now();
      const maxWaitMs = 15 * 60 * 1000;

      while (Date.now() - startedAt < maxWaitMs) {
        const bookInfo = await this.spokarr.getBook(primaryAsin);
        const req =
          bookInfo.request ??
          (await this.spokarr.getRequests()).find(
            (r) => r.id === primaryReqId || r.asin === primaryAsin
          );

        const absId = bookInfo.status?.absId ?? req?.absId ?? null;
        const state = req?.status ?? bookInfo.status?.state;

        if ((state === 'available' || bookInfo.status?.state === 'available') && absId) {
          this.emit(entry, {
            status: 'ready',
            progress: 100,
            message: 'Ready to play!',
            libraryItemId: absId,
          });
          return;
        }

        if (state === 'not_found' || state === 'failed' || state === 'declined') {
          await this.failJob(
            entry,
            `Couldn't find a playable copy of "${entry.job.title}" right now.`,
            `AudioStream Grab Failed: ${entry.job.title}`,
            `User "${requestedByUsername}" tried to play "${entry.job.title}" (ASIN: ${primaryAsin}), but Spokarr reported "${state}". Please check manually.`
          );
          return;
        }

        if (state === 'processing') {
          this.emit(entry, {
            status: 'processing',
            progress: 100,
            message: 'Importing into your library…',
          });
        } else if (state === 'downloading') {
          const pct = Math.max(0, Math.min(100, Math.round(req?.progress ?? 0)));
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

        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }

      await this.failJob(
        entry,
        'This download is taking longer than expected. It will finish in the background.',
        `AudioStream Grab Timed Out: ${entry.job.title}`,
        `Grab for "${entry.job.title}" (ASIN: ${primaryAsin}) by "${requestedByUsername}" exceeded 15 minutes in AudioStream.`
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.failJob(
        entry,
        'Something went wrong starting this audiobook.',
        `AudioStream Grab Error: ${entry.job.title}`,
        `Error grabbing "${entry.job.title}" (ASIN: ${primaryAsin}) for "${requestedByUsername}": ${errMsg}`
      );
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
