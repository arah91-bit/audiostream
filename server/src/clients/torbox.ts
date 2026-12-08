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

async function request(url: URL, signal: AbortSignal, token?: string, form?: FormData): Promise<unknown> {
  const response = await fetch(url, {
    ...(form && { method: 'POST', body: form }),
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('TorBox account API is unavailable.');
  }
  const envelope = await response.json() as { success?: boolean; data?: unknown };
  if (envelope.success !== true) throw new Error('TorBox account API is unavailable.');
  return envelope.data;
}

export class TorboxClient {
  async list(token: string, signal: AbortSignal, fresh = false): Promise<unknown[]> {
    // Fresh inventory is used only to find an existing public torrent by hash.
    const pageSize = fresh ? 1000 : 100;
    if (!fresh) signal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const torrents: unknown[] = [];
    for (let offset = 0; offset < 10_000; offset += pageSize) {
      const url = new URL(origin + '/mylist');
      url.search = new URLSearchParams({ offset: String(offset), limit: String(pageSize) }).toString();
      if (fresh) {
        url.searchParams.set('bypass_cache', 'true');
        url.searchParams.set('files', 'false');
      }
      const page = await request(url, signal, token);
      if (!Array.isArray(page) || page.length > pageSize) throw new Error('TorBox inventory could not be verified.');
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
        throw new Error('TorBox returned an unsupported media host.');
      }
      const response = await fetch(url, { redirect: 'manual', signal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('Location');
      await response.body?.cancel();
      url = location ? URL.parse(location, url) : null;
    }
    throw new Error('Too many TorBox media redirects.');
  }
}
