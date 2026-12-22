import { ConfigurationError, connectionUrlSetting, type ConfigurationSetting,
  type InstallationConnection } from '../lib/installation-configuration.js';
import { isObject } from '../lib/installation-documents.js';

const audiobookCategory = 3030;
const urlSetting = connectionUrlSetting('publicProwlarrUrl');
const fields = ['publicProwlarrUrl', 'publicProwlarrApiKey', 'publicProwlarrIndexerIds'] as const;
type Settings = Readonly<Record<string, string>>;

export const publicProwlarrSettings: ConfigurationSetting[] = [
  { ...urlSetting, parse: (value) => value === '' ? '' : urlSetting.parse(value) },
  {
    name: 'publicProwlarrApiKey', file: 'secrets.json',
    parse(value) {
      if (typeof value !== 'string' || value.trim().length > 4096 || /\s/.test(value.trim())) {
        throw new Error('Enter a public Prowlarr API key or leave it blank.');
      }
      return value.trim();
    },
  },
  {
    name: 'publicProwlarrIndexerIds',
    parse(value) {
      if (value === '') return '';
      const ids = typeof value === 'string' && value.length <= 1024 ? value.split(',').map((id) => id.trim()) : [];
      if (!ids.length || ids.some((id) => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
        throw new Error('Enter a comma-separated list of approved public torrent indexer IDs.');
      }
      return [...new Set(ids)].join(',');
    },
  },
];

function normalizedEndpoint(value: string): string {
  const url = new URL(value);
  url.hostname = url.hostname.replace(/\.$/, '');
  return url.href.replace(/\/+$/, '');
}

export function validatePublicProwlarr(settings: Settings): void {
  const { publicProwlarrUrl, publicProwlarrApiKey, personalProwlarrUrl, personalProwlarrApiKey } = settings;
  if (publicProwlarrUrl && personalProwlarrUrl &&
      normalizedEndpoint(publicProwlarrUrl) === normalizedEndpoint(personalProwlarrUrl)) {
    throw new ConfigurationError('config.json', 'publicProwlarrUrl', 'Use a separate public Prowlarr connection.');
  }
  if (publicProwlarrApiKey && publicProwlarrApiKey === personalProwlarrApiKey) {
    throw new ConfigurationError('secrets.json', 'publicProwlarrApiKey', 'Use a separate public Prowlarr API key.');
  }
}

export const firstPassSeeders = 10;

export interface PublicRelease {
  size?: number;
  seeders?: number;
  title: string;
  hash: string;
  indexerId: number;
}

export class PublicProwlarr {
  static isConfigured(settings: Settings): boolean {
    try {
      validatePublicProwlarr(settings);
      return fields.every((field) => Boolean(settings[field]));
    } catch {
      return false;
    }
  }

  private readonly ids: number[];

  constructor(private readonly settings: Settings, private readonly signal?: AbortSignal) {
    if (!PublicProwlarr.isConfigured(settings)) throw new Error('Public Prowlarr is unavailable.');
    this.ids = settings.publicProwlarrIndexerIds.split(',').map(Number);
  }

  private async request(endpoint: string, timeout: number): Promise<unknown> {
    const deadline = AbortSignal.timeout(timeout);
    const response = await fetch(new URL(endpoint, this.settings.publicProwlarrUrl + '/'), {
      headers: { 'X-Api-Key': this.settings.publicProwlarrApiKey },
      redirect: 'error',
      signal: this.signal ? AbortSignal.any([this.signal, deadline]) : deadline,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Public Prowlarr is unavailable.');
    }
    return response.json();
  }

  async verifyIndexers(selected?: number): Promise<void> {
    if (selected !== undefined && !this.ids.includes(selected)) throw new Error('The public indexer is not approved.');
    await this.verifyApprovedIndexers(selected === undefined ? this.ids : [selected]);
  }

  private async verifyApprovedIndexers(requiredEnabled: number[]): Promise<void> {
    const raw = await this.request('api/v1/indexer', 8000);
    if (!Array.isArray(raw)) throw new Error('Public Prowlarr returned invalid indexers.');
    const rows = raw.filter(isObject);
    for (const id of this.ids) {
      const matches = rows.filter((row) => row.id === id);
      if (matches.length !== 1 || matches[0].privacy !== 'public' || matches[0].protocol !== 'torrent' ||
          (requiredEnabled.includes(id) && matches[0].enable !== true)) throw new Error('An approved indexer is no longer a public torrent indexer.');
    }
  }

  async search(query: string, permitted = (_id: number) => true, category: 3030 | 7020 = audiobookCategory): Promise<{ releases: PublicRelease[]; hasRejectedRows: boolean }> {
    const allowed = this.ids.filter(permitted);
    if (!allowed.length) return { releases: [], hasRejectedRows: false };
    await this.verifyApprovedIndexers(allowed);
    const params = new URLSearchParams({ query, type: 'search', categories: String(category) });
    for (const id of allowed) params.append('indexerIds', String(id));
    const raw = await this.request(`api/v1/search?${params}`, 90_000);
    if (!Array.isArray(raw)) throw new Error('Public Prowlarr returned invalid releases.');
    let hasRejectedRows = false;
    const releases = raw.flatMap((row) => {
      if (!isObject(row) || typeof row.indexerId !== 'number' || !allowed.includes(row.indexerId) || row.protocol !== 'torrent' ||
          (row.privacy !== undefined && row.privacy !== 'public') ||
          (row.private !== undefined && row.private !== false) ||
          (row.isPrivate !== undefined && row.isPrivate !== false)) {
        hasRejectedRows = true;
        return [];
      }
      if (!Array.isArray(row.categories) || !row.categories.some((entry) => isObject(entry) &&
            entry.id === category) || typeof row.title !== 'string' || row.title.length > 512 ||
          typeof row.infoHash !== 'string' || !/^[a-f0-9]{40}$/i.test(row.infoHash)) return [];
      const seeders = typeof row.seeders === 'number' && Number.isSafeInteger(row.seeders) && row.seeders >= 0 ? row.seeders : undefined;
      return [{ ...(category === 7020 && typeof row.size === 'number' && { size: row.size }), seeders, title: row.title, hash: row.infoHash.toLowerCase(), indexerId: row.indexerId }];
    });
    return { releases, hasRejectedRows };
  }
}

export const publicProwlarrConnection: InstallationConnection = {
  name: 'publicProwlarr', optional: true, fields,
  async check(settings) {
    try {
      await new PublicProwlarr(settings).verifyIndexers();
    } catch {
      throw new ConfigurationError('config.json', 'publicProwlarrIndexerIds',
        'Verify the public Prowlarr URL, key, and approved enabled public torrent indexers.');
    }
  },
};
