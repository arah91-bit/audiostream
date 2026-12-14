import { RecordingMismatch } from '../lib/acquisition-error.js';
import { firstPassSeeders } from './public-prowlarr.js';
import { ConfigurationError, connectionUrlSetting, type ConfigurationSetting,
  type InstallationConnection } from '../lib/installation-configuration.js';

const audiobookCategory = 3030;
const maxPayloadBytes = 8 * 1024 * 1024;
export type PersonalProtocol = 'torrent' | 'usenet';

export interface PersonalRelease {
  size?: number;
  guid: string;
  title: string;
  indexerId: number;
  protocol: PersonalProtocol;
  categories: { id: number }[];
  magnetUrl?: string;
  downloadUrl?: string;
}

export function optionalLocalSetting(name: string, secret = false): ConfigurationSetting {
  return {
    name, ...(secret && { file: 'secrets.json' }),
    parse(value) {
      if (typeof value !== 'string' || value.length > 2048) throw new Error('Enter a value up to 2048 characters.');
      return value.trim();
    },
  };
}

export function localServiceBase(url: string): URL {
  const base = new URL(url + '/');
  const host = base.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'torbox.app' || host.endsWith('.torbox.app')) throw new Error('Enter the installation’s local service URL.');
  return base;
}

export function optionalLocalUrl(name: string): ConfigurationSetting {
  const setting = connectionUrlSetting(name);
  return { ...setting, parse(value) {
    if (value === '') return '';
    const parsed = setting.parse(value);
    localServiceBase(parsed);
    return parsed;
  } };
}

export const personalProwlarrSettings = [
  optionalLocalUrl('personalProwlarrUrl'),
  optionalLocalSetting('personalProwlarrApiKey', true),
];

export const personalProwlarrConnection: InstallationConnection = {
  name: 'personalProwlarr', optional: true,
  fields: ['personalProwlarrUrl', 'personalProwlarrApiKey'],
  async check(settings) {
    try {
      const connection = new PersonalProwlarr(settings);
      if (await connection.hasEnabledIndexers()) return;
    } catch {
      // The health response must never include endpoint credentials or an upstream body.
    }
    throw new ConfigurationError('config.json', 'personalProwlarrUrl', 'Personal Prowlarr did not return an enabled indexer.');
  },
};

export class PersonalProwlarr {
  private readonly base: URL;
  private readonly headers: HeadersInit;

  constructor(settings: Readonly<Record<string, string>>, private readonly signal?: AbortSignal) {
    this.base = localServiceBase(settings.personalProwlarrUrl);
    this.headers = { 'X-Api-Key': settings.personalProwlarrApiKey };
  }

  private request(url: URL, timeout = 8000): Promise<Response> {
    const deadline = AbortSignal.timeout(timeout);
    return fetch(url, { headers: this.headers, redirect: 'manual',
      signal: this.signal ? AbortSignal.any([deadline, this.signal]) : deadline });
  }

  private async json(endpoint: string, timeout?: number): Promise<unknown> {
    const result = await this.request(new URL(endpoint, this.base), timeout);
    if (!result.ok) throw new Error('Personal Prowlarr did not respond.');
    return result.json();
  }

  async hasEnabledIndexers(): Promise<boolean> {
    return (await this.indexerIds()).length > 0;
  }

  async indexerIds(protocol?: PersonalProtocol): Promise<number[]> {
    return [...(await this.enabledIndexers(protocol)).keys()];
  }

  private async enabledIndexers(protocol?: PersonalProtocol): Promise<Map<number, string>> {
    const indexers = await this.json('api/v1/indexer');
    if (!Array.isArray(indexers)) throw new Error('Personal Prowlarr returned invalid indexers.');
    return new Map<number, string>(indexers.flatMap((item) => item?.enable === true && (protocol ? item.protocol === protocol : ['torrent', 'usenet'].includes(item.protocol)) &&
      Number.isSafeInteger(item.id) && item.id > 0 ? [[item.id, item.privacy]] : []));
  }

  async search(protocol: PersonalProtocol, query: string, permitted = (_id: number) => true, category: 3030 | 7020 = audiobookCategory): Promise<PersonalRelease[]> {
    const available = await this.enabledIndexers(protocol);
    const indexers = [...available.keys()].filter(permitted);
    if (!indexers.length) return [];
    const params = new URLSearchParams({ query, type: 'search', categories: String(category) });
    for (const id of indexers) params.append('indexerIds', String(id));
    const releases = await this.json(`api/v1/search?${params}`, 90_000);
    if (!Array.isArray(releases)) throw new Error('Personal Prowlarr returned invalid releases.');
    return releases.filter((release): release is PersonalRelease =>
      release?.protocol === protocol && indexers.includes(release.indexerId) &&
      (protocol !== 'torrent' || (available.get(release.indexerId) !== 'public' && release.privacy !== 'public') ||
        (Number.isSafeInteger(release.seeders) && release.seeders >= firstPassSeeders)) &&
      typeof release.title === 'string' && typeof release.guid === 'string' && Boolean(release.guid) &&
      Array.isArray(release.categories) && release.categories.some((entry: { id?: number } | null) =>
        entry?.id === category));
  }

  // Prowlarr can hand off a Newznab download to the configured indexer.
  // Never forward the local API key, trust a release-provided origin, or
  // follow further redirects from the provider.
  private async nzbUrl(release: PersonalRelease, location: string | null) {
    if (!location || release.protocol !== 'usenet' || !release.categories.some(c => c.id === 7020)) return;
    const url = URL.parse(location);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash ||
        !(/^\/getnzb\/[^/]+$/.test(url.pathname) ||
          (url.pathname === '/api' && url.searchParams.get('t') === 'get'))) return;
    const all = await this.json('api/v1/indexer');
    if (!Array.isArray(all)) return;
    const indexer = all.find(i => i?.enable && i.protocol === 'usenet' && i.id === release.indexerId);
    if (!Array.isArray(indexer?.fields)) return;
    const base = indexer.fields.find((f: { name: string }) => f?.name === 'baseUrl')?.value;
    if (typeof base === 'string' && localServiceBase(base).origin === url.origin) return url;
  }

  async payload(release: PersonalRelease): Promise<string | Uint8Array<ArrayBuffer>> {
    const isMagnet = (value: unknown): value is string => release.protocol === 'torrent' &&
      typeof value === 'string' && value.length <= 32_768 && /^magnet:\?/.test(value);
    if (isMagnet(release.magnetUrl)) return release.magnetUrl;
    if (isMagnet(release.downloadUrl)) return release.downloadUrl;
    if (typeof release.downloadUrl !== 'string') throw new Error('Personal release has no download.');
    const url = new URL(release.downloadUrl, this.base);
    if (url.origin !== this.base.origin || url.pathname !== this.base.pathname + release.indexerId + '/download' ||
        url.username || url.password) throw new Error('Personal release download escaped its connection.');
    let response = await this.request(url, 60_000);
    let redirected = false;
    if (response.status >= 300 && response.status < 400) {
      const magnet = response.headers.get('Location');
      if (isMagnet(magnet)) return magnet;
      await response.body?.cancel();
      const destination = await this.nzbUrl(release, magnet);
      if (!destination) throw new RecordingMismatch('The selected release requires an unsupported download redirect.');
      const timeout = AbortSignal.timeout(60_000);
      response = await fetch(destination, { redirect: 'error',
        signal: this.signal ? AbortSignal.any([timeout, this.signal]) : timeout });
      redirected = true;
    }
    if (!response.ok || !response.body) throw new Error('Personal release download failed.');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maxPayloadBytes) throw new Error('Personal release download exceeded the limit.');
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const payload = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      payload.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (!size) throw new Error('Personal Prowlarr returned an empty download.');
    if (redirected && !/<nzb(?:\s|>)/i.test(new TextDecoder().decode(payload.subarray(0, 4096)))) {
      throw new Error('The indexer did not return an NZB file.');
    }
    return payload;
  }
}
