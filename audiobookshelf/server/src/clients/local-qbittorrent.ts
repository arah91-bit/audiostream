import { RecordingMismatch } from '../lib/acquisition-error.js';
import path from 'node:path';
import type { PersonalImportConfig } from '../config.js';
import { checkLocalImportMounts, localAudioFiles, safeRelativePath, type LocalAudioMapping } from '../services/local-audio-files.js';
import { audioExtension } from '../services/staged-audio-publisher.js';
import type { PersonalDownloader } from '../services/personal-grab.js';
import { ConfigurationError, type InstallationConnection } from '../lib/installation-configuration.js';
import { localServiceBase, optionalLocalSetting, optionalLocalUrl, PersonalProwlarr } from './personal-prowlarr.js';

export const personalTorrentSettings = [
  optionalLocalUrl('qBittorrentUrl'),
  optionalLocalSetting('qBittorrentUsername', true),
  optionalLocalSetting('qBittorrentPassword', true),
];

export const personalTorrentConnection: InstallationConnection = {
  name: 'qBittorrent', optional: true,
  fields: personalTorrentSettings.map(({ name }) => name),
  async check(settings) {
    try {
      await new LocalQBittorrent(settings).check();
    } catch {
      throw new ConfigurationError('config.json', 'qBittorrentUrl', 'The local qBittorrent Web API could not be verified.');
    }
  },
};

export function personalTorrentImportConnection(config?: PersonalImportConfig): InstallationConnection {
  return {
    name: 'personalTorrentImport', optional: true, checkIntervalMs: 30_000,
    fields: config ? [...personalTorrentConnection.fields, 'personalProwlarrUrl', 'personalProwlarrApiKey',
      'absUrl', 'absLibraryId', 'absApiKey'] : ['personalTorrentImportMounts'],
    async check(settings) {
      try {
        if (config) {
          await checkLocalImportMounts(config);
          if ((await new PersonalProwlarr(settings).indexerIds('torrent')).length > 0) return;
        }
      } catch {
        // Never include download paths or upstream bodies in readiness errors.
      }
      throw new ConfigurationError('config.json', 'qBittorrentUrl',
        'Personal torrent import needs enabled torrent indexers and accessible completed, work and library mounts.');
    },
  };
}

export class LocalQBittorrent {
  private readonly base: URL;
  private readonly credentials: URLSearchParams;
  private cookie: string | undefined;

  constructor(settings: Readonly<Record<string, string>>, private readonly signal?: AbortSignal) {
    this.base = localServiceBase(settings.qBittorrentUrl);
    this.credentials = new URLSearchParams({ username: settings.qBittorrentUsername, password: settings.qBittorrentPassword });
  }

  private request(endpoint: string, body?: URLSearchParams | FormData): Promise<Response> {
    const deadline = AbortSignal.timeout(15_000);
    return fetch(new URL('api/v2/' + endpoint, this.base), {
      method: body ? 'POST' : 'GET', body, redirect: 'error',
      headers: { Origin: this.base.origin, Referer: this.base.href, ...(this.cookie && { Cookie: this.cookie }) },
      signal: this.signal ? AbortSignal.any([deadline, this.signal]) : deadline,
    });
  }

  private async authenticate(): Promise<void> {
    const response = await this.request('auth/login', this.credentials);
    const cookies = response.headers.getSetCookie().flatMap((header) => /^[\w-]+=[^;,\s]+/.exec(header)?.[0] ?? []);
    const cookie = cookies.find((value) => /^(?:SID|QBT_SID_\d+)=/.test(value)) ??
      (cookies.length === 1 ? cookies[0] : undefined);
    if (!response.ok || (await response.text()).trim() !== 'Ok.' || !cookie) {
      throw new Error('Local qBittorrent authentication failed.');
    }
    this.cookie = cookie;
  }

  async call(endpoint: string, body?: FormData): Promise<Response> {
    if (!this.cookie) await this.authenticate();
    let response = await this.request(endpoint, body);
    if (!body && [401, 403].includes(response.status)) {
      this.cookie = undefined;
      await this.authenticate();
      response = await this.request(endpoint);
    }
    if (!response.ok) throw new Error('Local qBittorrent request failed.');
    return response;
  }

  async check(): Promise<void> {
    const response = await this.call('app/webapiVersion');
    const version = (await response.text()).trim();
    if (!/^2\.\d+\.\d+$/.test(version)) throw new Error('Local qBittorrent returned an unknown Web API version.');
  }
}

interface Torrent {
  hash: string;
  tags: string;
  state: string;
  progress: number;
  save_path: string;
  content_path: string;
}
interface TorrentFile { name: string; progress: number; size: number; index: number }

const torrentHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const completedState = /^(?:uploading|stalledUP|forcedUP|queuedUP|pausedUP|stoppedUP)$/;

export function createQBittorrentAdapter(settings: Readonly<Record<string, string>>, mapping: LocalAudioMapping,
  signal: AbortSignal, kind: 'audio' | 'ebook' = 'audio'): PersonalDownloader {
  const client = new LocalQBittorrent(settings, signal);
  async function info(query: URLSearchParams): Promise<Torrent[]> {
    const torrents = await (await client.call(`torrents/info?${query}`)).json();
    if (!Array.isArray(torrents) || torrents.some((entry) => !torrentHash.test(entry?.hash))) {
      throw new Error('Local qBittorrent returned invalid torrent details.');
    }
    return torrents as Torrent[];
  }
  return {
    async find(tag) {
      const torrents = await info(new URLSearchParams({ tag }));
      if (torrents.length > 1 || torrents.some((entry) =>
        typeof entry.tags !== 'string' || !entry.tags.split(',').some((value) => value.trim() === tag))) {
        throw new Error('Local qBittorrent could not identify the submitted torrent.');
      }
      return torrents[0]?.hash ?? null;
    },
    async add(tag, payload) {
      const form = new FormData();
      form.set('tags', tag);
      form.set('savepath', mapping.remoteDirectory);
      form.set('autoTMM', 'false');
      if (typeof payload === 'string') {
        if (!/^magnet:\?/.test(payload) || /[\u0000-\u001f\u007f]/.test(payload)) throw new Error('The personal torrent magnet is invalid.');
        const hashes = new URL(payload).searchParams.getAll('xt');
        if (!hashes.some((hash) => /^urn:(?:btih:(?:[a-f\d]{40}|[a-z2-7]{32})|btmh:1220[a-f\d]{64})$/i.test(hash))) {
          throw new Error('The personal torrent magnet has no valid info hash.');
        }
        form.set('urls', payload);
      } else {
        if (payload[0] !== 100 || payload.at(-1) !== 101) throw new Error('The personal torrent payload is invalid.');
        form.set('torrents', new Blob([payload], { type: 'application/x-bittorrent' }), 'recording.torrent');
      }
      const response = await client.call('torrents/add', form);
      const result = (await response.text()).trim();
      if (result === 'Fails.') throw new RecordingMismatch('qBittorrent declined the release or already has it under another download.');
      if (result !== 'Ok.' && result !== '') throw new Error('Local qBittorrent did not accept the torrent.');
    },
    async inspect(id) {
      if (!torrentHash.test(id)) throw new Error('The saved qBittorrent identifier is invalid.');
      const torrents = await info(new URLSearchParams({ hashes: id }));
      if (!torrents.length) return null;
      if (torrents.length !== 1 || torrents[0].hash !== id) throw new Error('Local qBittorrent returned a different torrent.');
      const torrent = torrents[0];
      if (['error', 'missingFiles', 'unknown'].includes(torrent.state)) throw new Error('The local torrent requires attention.');
      if (['metaDL', 'forcedMetaDL', 'checkingResumeData', 'allocating'].includes(torrent.state)) return { progress: 0 };
      const manifest = await (await client.call(`torrents/files?${new URLSearchParams({ hash: id })}`)).json();
      if (!Array.isArray(manifest) || manifest.some((file) => typeof file?.name !== 'string')) {
        throw new Error('Local qBittorrent returned an invalid file list.');
      }
      const audio = (manifest as TorrentFile[]).filter(({ name }) => audioExtension(name));
      const progress = audio.length && audio.every((file) =>
        Number.isFinite(file.progress) && Number.isSafeInteger(file.size) && file.size > 0)
        ? Math.floor(100 * audio.reduce((total, { progress, size }) => total + Math.max(0, Math.min(1, progress)) * size, 0) /
          audio.reduce((total, { size }) => total + size, 0))
        : 0;
      if (torrent.progress !== 1 || !completedState.test(torrent.state)) {
        const fraction = Number(torrent.progress);
        return { progress: kind === 'ebook' && Number.isFinite(fraction)
          ? Math.max(0, Math.min(99, Math.floor(fraction * 100))) : Math.min(progress, 99) };
      }
      if (audio.some((file) => file.progress !== 1)) throw new Error('The local torrent has incomplete audio files.');

      const save = torrent.save_path?.replace(/\/$/, '');
      const content = torrent.content_path;
      if (typeof save !== 'string' || typeof content !== 'string' || !save.startsWith('/') || !content.startsWith('/') ||
          !safeRelativePath(save.slice(1)) || !safeRelativePath(content.slice(1)) ||
          !content.startsWith(save + '/') || audio.some(({ name }) => !safeRelativePath(name))) {
        throw new Error('Local qBittorrent returned an unsafe download path.');
      }
      if (kind === 'ebook') {
        if (save !== mapping.remoteDirectory || !manifest.length || manifest.some(file =>
          !safeRelativePath(file.name) || file.progress !== 1 ||
          !(save + '/' + file.name === content || (save + '/' + file.name).startsWith(content + '/')))) {
          throw new Error('Ebook torrent content is incomplete or outside the selected download.');
        }
        return { progress: 100, storage: content };
      }
      const remoteFiles = audio.map(({ name, size }) => ({ remotePath: path.posix.join(save, name), bytes: size }));
      if (remoteFiles.some(({ remotePath }) => remotePath !== content && !remotePath.startsWith(content + '/'))) {
        throw new Error('An audio file is outside the selected torrent.');
      }
      return { progress: 100, files: await localAudioFiles(mapping, remoteFiles) };
    },
  };
}
