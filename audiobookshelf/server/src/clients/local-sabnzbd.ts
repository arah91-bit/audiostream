import { ConfigurationError, connectionUrlSetting, type ConfigurationSetting,
  type InstallationConnection } from '../lib/installation-configuration.js';

const baseSetting = connectionUrlSetting('sabnzbdUrl');

function validateEndpoint(url: URL): URL {
  const hostname = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (hostname === 'torbox.app' || hostname.endsWith('.torbox.app')) {
    throw new Error('Configure the local SABnzbd URL.');
  }
  return url;
}
export const sabnzbdSettings: ConfigurationSetting[] = [
  {
    ...baseSetting,
    parse(value) {
      if (value === '') return '';
      const parsed = baseSetting.parse(value);
      validateEndpoint(new URL(parsed));
      return parsed;
    },
  },
  {
    name: 'sabnzbdApiKey', file: 'secrets.json',
    parse(value) {
      if (typeof value !== 'string' || value.length > 2048) throw new Error('Enter a value up to 2048 characters.');
      return value.trim();
    },
  },
];

export const sabnzbdConnection: InstallationConnection = {
  name: 'sabnzbd', optional: true,
  fields: sabnzbdSettings.map(({ name }) => name),
  async check(settings) {
    try {
      await new LocalSabnzbd(settings).check();
    } catch {
      throw new ConfigurationError('config.json', 'sabnzbdUrl', 'The local SABnzbd API could not be verified.');
    }
  },
};

interface SabSlot {
  nzo_id: string;
  status: string;
  filename?: string;
  name?: string;
  nzb_name?: string;
  percentage?: string | number;
  storage?: string;
}

interface SabResponse {
  status?: boolean;
  error?: unknown;
  nzo_ids?: unknown;
  queue?: { slots: unknown };
  history?: { slots: unknown };
}

export class LocalSabnzbd {
  private readonly endpoint: URL;
  private readonly key: string;

  constructor(settings: Readonly<Record<string, string>>, private readonly signal?: AbortSignal) {
    this.endpoint = validateEndpoint(new URL('api', settings.sabnzbdUrl + '/'));
    this.key = settings.sabnzbdApiKey;
  }

  private async call(mode: string, params: Record<string, string>, body?: FormData): Promise<SabResponse> {
    const url = new URL(this.endpoint);
    url.search = new URLSearchParams({ output: 'json', apikey: this.key, ...params, ...(!body && { mode }) }).toString();
    const deadline = AbortSignal.timeout(15_000);
    try {
      const response = await fetch(url, {
        method: body ? 'POST' : 'GET', body, redirect: 'error',
        signal: this.signal ? AbortSignal.any([this.signal, deadline]) : deadline,
      });
      if (!response.ok) throw new Error();
      const result = await response.json() as SabResponse;
      if (!result || typeof result !== 'object' || result.error || result.status === false) throw new Error();
      return result;
    } catch {
      throw new Error('Local SABnzbd request failed.');
    }
  }

  private async slots(mode: 'queue' | 'history', params: Record<string, string>): Promise<SabSlot[]> {
    const slots = (await this.call(mode, params))[mode]?.slots;
    if (!Array.isArray(slots) || slots.some((item) => typeof item?.status !== 'string' ||
        typeof item?.nzo_id !== 'string' || !item.nzo_id)) {
      throw new Error('Local SABnzbd returned an invalid job list.');
    }
    return slots;
  }

  async check(): Promise<void> {
    await this.slots('queue', { limit: '1' });
  }

  async find(tag: string): Promise<string | null> {
    const params = { search: tag };
    const queue = await this.slots('queue', params);
    const history = await this.slots('history', params);
    const matches = new Set([...queue, ...history].filter((slot) =>
      slot.filename === tag || slot.name === tag || slot.nzb_name === tag + '.nzb',
    ).map((slot) => slot.nzo_id));
    if (matches.size > 1) throw new Error('Local SABnzbd returned multiple jobs for this acquisition.');
    return matches.values().next().value ?? null;
  }

  async add(tag: string, payload: string | Uint8Array<ArrayBuffer>): Promise<string> {
    if (typeof payload === 'string' || !payload.byteLength) {
      throw new Error('Local SABnzbd requires an NZB file.');
    }
    const body = new FormData();
    body.set('mode', 'addfile');
    body.set('nzbname', tag);
    body.set('script', 'None');
    body.set('pp', '3');
    body.set('nzbfile', new Blob([payload], { type: 'application/x-nzb' }), tag + '.nzb');
    const added = await this.call('addfile', {}, body);
    if (added.status !== true || !Array.isArray(added.nzo_ids) || added.nzo_ids.length !== 1 ||
        typeof added.nzo_ids[0] !== 'string' || !added.nzo_ids[0]) {
      throw new Error('Local SABnzbd did not confirm exactly one NZB job.');
    }
    return added.nzo_ids[0];
  }

  async inspect(id: string): Promise<{ progress: number; storage?: string } | null> {
    const params = { nzo_ids: id };
    const historyMatches = (await this.slots('history', params)).filter((slot) => slot.nzo_id === id);
    if (historyMatches.length > 1) throw new Error('Local SABnzbd returned an ambiguous history job.');
    const history = historyMatches[0];
    if (history?.status === 'Failed') throw new Error('Local SABnzbd could not complete the selected NZB.');
    if (history?.status === 'Completed') {
      if (typeof history.storage !== 'string' || !history.storage) {
        throw new Error('Local SABnzbd did not report a completed media path.');
      }
      return { progress: 100, storage: history.storage };
    }
    if (history) return { progress: 99 };

    const queueMatches = (await this.slots('queue', params)).filter((slot) => slot.nzo_id === id);
    if (queueMatches.length > 1) throw new Error('Local SABnzbd returned an ambiguous queued job.');
    const queued = queueMatches[0];
    if (!queued) return null;
    const percentage = Number(queued.percentage);
    return { progress: Number.isFinite(percentage) ? Math.max(0, Math.min(99, percentage)) : 0 };
  }
}
