import { randomUUID } from 'node:crypto';
import { canGrabSeriesBook, type CatalogBook, type GrabJob } from '@audiostream/shared';
import type { SavedStore } from '../db/saved-store.js';
import type { EbookImports } from './ebook-imports.js';
import type { GrabOrchestrator } from './orchestrator.js';
import type { RecordingRequests } from './recording-requests.js';

function active(job: GrabJob): boolean {
  return job.status !== 'ready' && job.status !== 'failed';
}

// Keep the queue on the listener's Saved cards. A restart resumes with that
// listener's next request, without persisting their Audiobookshelf token.
export class SeriesGrabs {
  private running = new Set<string>();
  private closed = false;

  constructor(
    private readonly saved: SavedStore,
    private readonly requests: RecordingRequests,
    private readonly orchestrator: GrabOrchestrator,
    private readonly ebooks?: EbookImports,
  ) {}

  close() {
    this.closed = true;
  }

  enqueue(userId: string, token: string, catalog: CatalogBook[], selected?: Set<string>) {
    const saved = this.saved.list(userId);
    const today = new Date().toISOString().slice(0, 10);
    let order = saved.reduce((max, item) => Math.max(max, item.unstartedGrab?.seriesGrabOrder ?? 0), 0);
    const jobs = catalog.flatMap(book => {
      if ((selected && !selected.has(book.id)) || !canGrabSeriesBook(book, today)) return [];
      const existing = this.saved.get(userId, book.id)?.unstartedGrab;
      if (existing?.status === 'ready') return [];
      if (existing && active(existing)) return [{ book, job: existing }];
      const id = `series-${randomUUID()}`;
      const job: GrabJob = {
        id, seriesGrabId: id, seriesGrabOrder: ++order, title: book.title,
        asins: book.defaultEdition.asins.map(asin => asin.toUpperCase()),
        status: 'queued', progress: 0, message: 'Waiting for the previous book…', libraryItemId: null,
      };
      this.requests.startGrab(userId, book, job);
      return [{ book, job }];
    });
    this.resume(userId, token);
    return jobs;
  }

  resume(userId: string, token: string) {
    if (this.closed || this.running.has(userId)) return;
    this.running.add(userId);
    // A temporary failure during restoration can be retried on the next request.
    void this.run(userId, token).catch(() => {}).finally(() => this.running.delete(userId));
  }

  private async run(userId: string, token: string) {
    while (!this.closed) {
      const [next] = this.saved.list(userId).flatMap(({book, unstartedGrab: job}) =>
        job?.seriesGrabOrder !== undefined && active(job) ? [{book, job, order: job.seriesGrabOrder}] : []
      ).sort((a, b) => a.order - b.order);
      if (!next) return;
      const { book, job } = next;
      let started: GrabJob | null;
      if (job.status === 'queued') {
        const verified = await this.orchestrator.verifyAsinRecording(job.title, job.asins);
        const current = () => !this.closed && this.saved.get(userId, book.id)?.unstartedGrab?.id === job.id;
        if (!current()) continue;
        started = await this.orchestrator.startRecording(job.title, job.asins, undefined, verified, {
          absToken: token,
          onStart: actual => {
            if (!current()) throw new Error('Series selection changed');
            this.requests.startGrab(userId, book, {
              ...actual, seriesGrabId: job.id, seriesGrabOrder: job.seriesGrabOrder,
            });
          },
        });
        if (!started && current()) {
          const failed: GrabJob = {
            ...job, id: `grab-unavailable-${job.id}`, status: 'failed', message: 'Acquisition is unavailable.',
          };
          this.requests.startGrab(userId, book, failed);
          await this.requests.captureFailure(failed);
          continue;
        }
      } else {
        started = await this.orchestrator.resolveOrRehydrateJob(job.id, {
          absToken: token, fallbackGrab: job, authors: book.authors,
        });
      }
      if (!started || this.closed) return;
      if (!this.saved.updateGrab(userId, book, started)) continue;
      if (!active(started)) continue;
      if (!this.orchestrator.getJob(started.id)) return;
      await new Promise<void>(resolve => {
        let done = false;
        let unsubscribe: (() => void) | undefined;
        unsubscribe = this.orchestrator.subscribe(started.id, updated => {
          if (this.closed) return;
          const retained = this.saved.updateGrab(userId, book, updated);
          if (retained && updated.status === 'ready' && updated.libraryItemId && updated.asins[0]) {
            this.ebooks?.attached(userId, token, book.id, updated.asins[0], updated.libraryItemId);
          }
          if (!retained || !active(updated)) {
            done = true;
            unsubscribe?.();
            resolve();
          }
        }, token);
        if (done) unsubscribe();
      });
    }
  }
}
