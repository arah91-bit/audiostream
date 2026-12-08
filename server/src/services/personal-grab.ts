import { collectReleaseResults } from './collect-release-results.js';
import { searchSelection, indexerPriorities } from '../db/indexer-priorities.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { GrabJob, QualityProfile } from '@audiostream/shared';
import { PersonalProwlarr, type PersonalProtocol, type PersonalRelease } from '../clients/personal-prowlarr.js';
import type { PersonalImportConfig } from '../config.js';
import type { DiscoveryCandidate } from './discovery-grouping.js';
import { checkLocalImportMounts } from './local-audio-files.js';
import { matchesLocalRelease, verifiedLocalRecording, type LocalRecording } from './personal-recording.js';
import { releaseLanguageAllowed, compareQuality, labeledReleaseQuality } from './quality-ranking.js';
import { StagedAudioPublisher, type StagedAudioFile } from './staged-audio-publisher.js';

type Settings = Readonly<Record<string, string>>;
type Row = {
  recording: string;
  protocol: PersonalProtocol | null;
  route_scope: string | null;
  release: string | null;
  payload: string | null;
  remote_id: string | null;
};
type Update = (patch: Partial<GrabJob>) => void;

// This result is reserved for successful searches across all eligible local
// protocols. A connection, payload or downloader failure still belongs locally.
export class NoCompatiblePersonalRelease extends Error {}


export interface PersonalDownloader {
  find(tag: string): Promise<string | null>;
  add(tag: string, payload: string | Uint8Array<ArrayBuffer>): Promise<string | void>;
  inspect(id: string): Promise<{ progress: number; files?: StagedAudioFile[] } | null>;
}

export interface PersonalDownloadRoute {
  protocol: PersonalProtocol;
  config: PersonalImportConfig;
  fields: readonly string[];
  create(settings: Settings, config: PersonalImportConfig, signal: AbortSignal): PersonalDownloader;
}

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export function personalGrabId(identity: Pick<GrabJob, 'asins' | 'source'>): string {
  const { asins, source } = identity;
  const key = asins.length ? asins.map((asin) => asin.toUpperCase())
    : [source?.provider, source && 'workId' in source ? source.workId : null, source?.recordingId];
  return 'grab-personal-' + digest(JSON.stringify(key)).slice(0, 32);
}

export function isPersonalGrab(id: string): boolean {
  return /^grab-personal-[a-f0-9]{32}$/.test(id);
}

function fingerprint(release: PersonalRelease): string {
  return digest(JSON.stringify([release.protocol, release.indexerId, release.guid, release.title]));
}

export class PersonalGrab {
  private readonly stop = new AbortController();
  private readonly pending = new Map<string, Promise<string>>();
  private readonly publishers = new Map<PersonalProtocol, StagedAudioPublisher>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly settings: () => Settings,
    private readonly routes: PersonalDownloadRoute[],
    private readonly pollIntervalMs = 2500,
    private readonly qualityProfile?: (id: string) => QualityProfile,
  ) {
    for (const route of routes) {
      this.publishers.set(route.protocol, new StagedAudioPublisher(route.config, settings, pollIntervalMs));
    }
  }

  private configuredRoutes(settings: Settings): PersonalDownloadRoute[] {
    if (!settings.personalProwlarrUrl || !settings.personalProwlarrApiKey ||
        !settings.absUrl || !settings.absLibraryId || !settings.absApiKey) return [];
    return this.routes.filter(({ fields }) => fields.every((field) => Boolean(settings[field])));
  }

  isConfigured(): boolean {
    return this.configuredRoutes(this.settings()).length > 0;
  }

  scope(): string {
    const { absUrl, absLibraryId } = this.settings();
    return digest(JSON.stringify([absUrl, absLibraryId]));
  }

  private routeScope(settings: Settings, route: PersonalDownloadRoute): string {
    // All endpoints and mount paths identify the route. Authentication may rotate.
    const urls = route.fields.filter((name) => /Url$/.test(name)).map((name) => settings[name]);
    const { stagingDirectory, targetDirectory, absTargetDirectory, completedDirectory, remoteDirectory } = route.config;
    return digest(JSON.stringify([
      settings.personalProwlarrUrl, urls, stagingDirectory, targetDirectory, absTargetDirectory, completedDirectory, remoteDirectory,
    ]));
  }

  private get(id: string, scope: string): Row | undefined {
    return this.db.prepare('SELECT * FROM personal_grabs WHERE job_id = ? AND scope = ?').get(id, scope) as Row | undefined;
  }

  prepare(id: string, scope: string, candidate: DiscoveryCandidate): boolean {
    const recording = verifiedLocalRecording(candidate);
    if (!recording) return false;
    const json = JSON.stringify(recording);
    this.db.prepare('INSERT OR IGNORE INTO personal_grabs (job_id, scope, recording) VALUES (?, ?, ?)')
      .run(id, scope, json);
    return this.get(id, scope)?.recording === json;
  }

  canResume(id: string, scope: string): boolean {
    return Boolean(this.get(id, scope));
  }

  async verify(id: string, scope: string, itemId: string, token: string): Promise<boolean> {
    const row = this.get(id, scope);
    if (!row?.protocol) return false;
    return await this.publishers.get(row.protocol)?.verifyForListener(id, itemId, token) ?? false;
  }

  async close(): Promise<void> {
    this.stop.abort();
    await Promise.all([...this.publishers.values()].map((publisher) => publisher.close()));
    await Promise.allSettled(this.pending.values());
  }

  run(id: string, scope: string, update: Update): Promise<string> {
    const key = `${id}:${scope}`;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const operation = this.acquire(id, scope, update).finally(() => this.pending.delete(key));
    this.pending.set(key, operation);
    return operation;
  }

  private async acquire(id: string, scope: string, update: Update): Promise<string> {
    const signal = this.stop.signal;
    const settings = this.settings();
    const source = new PersonalProwlarr(settings, signal);
    const stored = this.get(id, scope);
    if (!stored) throw new Error('The selected recording could not be verified.');
    const recording = JSON.parse(stored.recording) as LocalRecording;
    const query = [recording.metadata.title, ...recording.metadata.authors].join(' ');
    const routes = this.configuredRoutes(settings).filter(({ protocol }) => !stored.protocol || stored.protocol === protocol);

    const permitted = searchSelection(this.db,'personal');
    const profile = this.qualityProfile?.(id);
    const searches = !stored.protocol && permitted(0) ? routes.map(async (route) => {
      const releases = await source.search(route.protocol, query, permitted);
      return releases.filter((release) => matchesLocalRelease(release.title, recording) &&
        releaseLanguageAllowed(profile,release.title,recording.metadata.title,recording.metadata.language))
        .map((release) => ({ route, release }));
    }) : [];
    const priorities = indexerPriorities(this.db, 'personal');
    const { choices, failed } = await collectReleaseResults(searches);
    const [preferred] = choices.sort((a, b) => (profile
      ? compareQuality(labeledReleaseQuality(a.release.title), labeledReleaseQuality(b.release.title), profile) : 0) || priorities(a.release.indexerId) - priorities(b.release.indexerId));
    if (routes.length && !stored.protocol && !preferred) {
      if (failed) throw new Error('Personal release search failed.');
      throw new NoCompatiblePersonalRelease();
    }

    const route = preferred?.route ?? routes[0];
    if (!route) throw new Error('The selected local downloader is unavailable.');
    const { protocol, config } = route;
    const routeScope = this.routeScope(settings, route);
    if (stored.route_scope && routeScope !== stored.route_scope) throw new Error('The saved local route has changed.');
    const selectedRelease = preferred?.release;
    if (selectedRelease) {
      signal.throwIfAborted();
      this.db.prepare(`UPDATE personal_grabs SET protocol = ?, route_scope = ?, release = ?
        WHERE job_id = ? AND scope = ?`).run(protocol, routeScope, fingerprint(selectedRelease), id, scope);
    }

    await checkLocalImportMounts(config);
    const marker = 'audiostream-' + digest(JSON.stringify([id, scope, routeScope])).slice(0, 32);
    const downloader = route.create(settings, config, signal);
    const publisher = this.publishers.get(protocol)!;

    const getPayload = async () => {
      const selected = selectedRelease ?? (await source.search(protocol, query)).find((release) =>
        matchesLocalRelease(release.title, recording) && stored.release === fingerprint(release));
      if (!selected) throw new Error('The selected personal release is unavailable.');
      const payload = await source.payload(selected);
      const payloadIdentity = digest(payload);
      signal.throwIfAborted();
      if (stored.payload && stored.payload !== payloadIdentity) throw new Error('The reserved personal payload changed.');
      this.db.prepare('UPDATE personal_grabs SET payload = ? WHERE job_id = ? AND scope = ?')
        .run(payloadIdentity, id, scope);
      return payload;
    };

    return publisher.acquire(id, async () => {
      const remember = (remoteId: string) => this.db.prepare(
        'UPDATE personal_grabs SET remote_id = ? WHERE job_id = ? AND scope = ?',
      ).run(remoteId, id, scope);
      let remoteId = stored.remote_id ?? await downloader.find(marker);
      if (!remoteId) {
        const payload = await getPayload();
        signal.throwIfAborted();
        try {
          remoteId = await downloader.add(marker, payload) ?? null;
        } catch {
          // Reconcile the local tag before reporting a failed submission.
        }
        for (let check = 0; !remoteId && check < 10; check++) {
          remoteId = await downloader.find(marker);
          if (!remoteId) await delay(Math.min(this.pollIntervalMs, 1000), undefined, { signal });
        }
        if (!remoteId) throw new Error('The local downloader did not register the selected recording.');
      }
      remember(remoteId);
      const deadline = Date.now() + 24 * 60 * 60_000;
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        const state = await downloader.inspect(remoteId);
        if (!state) throw new Error('The selected download is no longer available.');
        if (state.files) return { ...recording, files: state.files };
        update({
          status: 'downloading', progress: state.progress,
          message: `Downloading the selected recording locally (${state.progress}%)…`,
        });
        await delay(this.pollIntervalMs, undefined, { signal });
      }
      throw new Error('The local download did not finish.');
    }, (patch) => {
      // The publisher reports transfer progress for remote producers. For a
      // local source it is processing already-downloaded files.
      update(patch.status === 'downloading' ? {
        status: 'processing', progress: 100, message: 'Preparing the complete local recording for import…',
      } : patch);
    });
  }
}
