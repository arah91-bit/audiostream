import { setTimeout as delay } from 'node:timers/promises';
import { AcquisitionError } from '../lib/acquisition-error.js';
import type { ConfigurationSetting } from '../lib/installation-configuration.js';

const origin = 'https://api.torbox.app/v1/api/torrents';

// TorBox publishes its download domains in its NextDNS support article.
const mediaDomains = ['torbox.app', 'tb-cdn.cx', 'tb-cdn.io', 'tb-cdn.pw', 'tb-cdn.sh',
  'tb-cdn.st', 'tb-cdn.to', 'tb-cdn.earth'];

export const torboxApiKeySetting: ConfigurationSetting = {
  name: 'torboxApiKey',
  file: 'secrets.json',
  parse(value) {
    if (typeof value !== 'string' || value.trim().length > 4096 || /\s/.test(value.trim())) {
      throw new Error('Enter a TorBox API key or leave it blank to disable account acquisition.');
    }
    return value.trim();
  },
};

export class TorrentAlreadyQueued extends Error {}

async function request(url: URL, signal: AbortSignal, token?: string, form?: FormData): Promise<unknown> {
  const response = await fetch(url, {
    ...(form && { method: 'POST', body: form }),
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    if (form && response.status === 400) {
      const error = await response.json().catch(() => null);
      if (error?.error === 'DIFF_ISSUE' && /already queued/i.test(error.detail ?? '')) {
        throw new TorrentAlreadyQueued('TorBox already queued this download.');
      }
    } else {
      await response.body?.cancel();
    }
    throw new AcquisitionError('TorBox account API is unavailable.');
  }
  const envelope = await response.json() as { success?: boolean; data?: unknown };
  if (envelope.success !== true) throw new AcquisitionError('TorBox account API is unavailable.');
  return envelope.data;
}

export class TorboxClient {
  async list(token: string, signal: AbortSignal, fresh = false): Promise<unknown[]> {
    const pageSize = 1000;
    const torrents: unknown[] = [];
    for (let offset = 0; offset <= 10_000; offset += pageSize) {
      const url = new URL(origin + '/mylist');
      url.search = new URLSearchParams({ offset: String(offset), limit: String(pageSize) }).toString();
      if (fresh) url.searchParams.set('bypass_cache', 'true');
      url.searchParams.set('files', 'false');
      const page = await request(url, signal, token);
      if (!Array.isArray(page) || page.length > pageSize) throw new Error('TorBox inventory could not be verified.');
      if (offset + page.length > 10_000) break;
      torrents.push(...page);
      if (page.length < pageSize) return torrents;
    }
    throw new Error('TorBox inventory exceeds the supported size.');
  }

  byId(token: string, id: number, signal: AbortSignal, fresh = false): Promise<unknown> {
    const url = new URL(origin + '/mylist');
    url.searchParams.set('id', String(id));
    if (fresh) url.searchParams.set('bypass_cache', 'true');
    return request(url, signal, token);
  }

  async isQueued(token: string, hash: string, signal: AbortSignal): Promise<boolean> {
    for (let offset = 0; ; offset += 1000) {
      const url = new URL('../queued/getqueued', origin + '/');
      url.search = new URLSearchParams({ type: 'torrent', bypass_cache: 'true', offset: String(offset), limit: '1000' }).toString();
      const page = await request(url, signal, token);
      if (!Array.isArray(page) || page.length > 1000) throw new Error('Invalid TorBox queue response.');
      if (page.some(row => typeof row?.hash === 'string' && row.hash.toLowerCase() === hash)) return true;
      if (page.length < 1000) return false;
    }
  }

  createPublicTorrent(token: string, hash: string, signal: AbortSignal): Promise<unknown> {
    if (!/^[a-f0-9]{40}$/.test(hash)) throw new Error('Invalid public torrent hash.');
    const form = new FormData();
    form.set('magnet', 'magnet:?xt=urn:btih:' + hash);
    return request(new URL(origin + '/createtorrent'), signal, token, form);
  }

  async open(token: string, torrentId: number, fileId: number, signal: AbortSignal): Promise<Response> {
    const download = new URL(origin + '/requestdl');
    download.search = new URLSearchParams({
      token, torrent_id: String(torrentId), file_id: String(fileId),
    }).toString();
    const link = await request(download, signal);
    let url = typeof link === 'string' ? URL.parse(link) : null;
    for (let redirects = 0; redirects <= 5; redirects++) {
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
        !mediaDomains.some(domain => url?.hostname.endsWith('.' + domain)) || url.hostname === 'api.torbox.app') {
        throw new AcquisitionError('TorBox returned an unsupported media host.');
      }
      let response = await fetch(url, { redirect: 'manual', signal });
      for (let attempt = 1; attempt <= 2 && [502, 503, 504].includes(response.status) && !response.headers.has('retry-after'); attempt++) {
        await response.body?.cancel();
        await delay(attempt * 1000, undefined, { signal });
        response = await fetch(url, { redirect: 'manual', signal });
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('Location');
      await response.body?.cancel();
      url = location ? URL.parse(location, url) : null;
    }
    throw new Error('Too many TorBox media redirects.');
  }
}
