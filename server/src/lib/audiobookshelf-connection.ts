import {
  ConfigurationError,
  connectionUrlSetting,
  type ConfigurationSetting,
  type InstallationConnection,
} from './installation-configuration.js';

export function audiobookshelfSettings(defaultUrl?: string, defaultLibraryId?: string): ConfigurationSetting[] {
  return [
    connectionUrlSetting('absUrl', defaultUrl),
    {
      name: 'absLibraryId',
      defaultValue: defaultLibraryId,
      parse(value) {
        if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.trim())) {
          throw new Error('Enter an Audiobookshelf library ID using letters, numbers, hyphens, or underscores.');
        }
        return value.trim();
      },
    },
    {
      name: 'absApiKey',
      file: 'secrets.json',
      parse(value) {
        if (typeof value !== 'string' || !/^[!-~]{1,4096}$/.test(value.trim())) {
          throw new Error('Enter an Audiobookshelf API key.');
        }
        return value.trim();
      },
    },
  ];
}

function libraryFrom(response: unknown): Record<string, unknown> {
  if (typeof response !== 'object' || response === null) return {};
  if ('library' in response && typeof response.library === 'object' && response.library !== null) {
    return response.library as Record<string, unknown>;
  }
  return response as Record<string, unknown>;
}

async function fetchLibraries(absUrl: string, absApiKey: string, suffix = ''): Promise<Response> {
  const signal = AbortSignal.timeout(3500);
  let response: Response;
  try {
    response = await fetch(`${absUrl}/api/libraries${suffix}`, {
      headers: { Authorization: `Bearer ${absApiKey}` },
      redirect: 'error',
      signal,
    });
  } catch {
    throw new ConfigurationError('config.json', 'absUrl', signal.aborted
      ? 'Audiobookshelf did not respond in time.'
      : 'Could not reach Audiobookshelf at the configured URL. Use the final URL without redirects.');
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new ConfigurationError('secrets.json', 'absApiKey', 'Audiobookshelf rejected this API key or its permissions.');
    }
    if (response.status === 404 && suffix) {
      throw new ConfigurationError('config.json', 'absLibraryId', 'The library was not found or this API key cannot access it.');
    }
    throw new ConfigurationError('config.json', 'absUrl', `Audiobookshelf returned HTTP ${response.status} while loading library information.`);
  }
  return response;
}

export async function listAudiobookLibraries(url: unknown, key: unknown, saved: Readonly<Record<string, string>>) {
  const [urlSetting, , keySetting] = audiobookshelfSettings();
  let absUrl: string;
  try {
    absUrl = urlSetting.parse(url);
  } catch {
    throw new ConfigurationError('config.json', 'absUrl', 'Enter the Audiobookshelf server URL.');
  }

  let absApiKey: string;
  try {
    absApiKey = keySetting.parse(key || (absUrl === saved.absUrl && saved.absApiKey));
  } catch {
    throw new ConfigurationError('secrets.json', 'absApiKey', 'Enter an API key for this Audiobookshelf server.');
  }

  const response = await fetchLibraries(absUrl, absApiKey);
  const payload = await response.json().catch(() => null);
  if (!Array.isArray(payload?.libraries)) {
    throw new ConfigurationError('config.json', 'absUrl', 'The server did not return an Audiobookshelf library list.');
  }
  return (payload.libraries as unknown[]).map(libraryFrom).flatMap(({ id, name, mediaType }) =>
    mediaType === 'book' && typeof id === 'string' && typeof name === 'string' ? [{ id, name }] : [],
  );
}

export const audiobookshelfConnection: InstallationConnection = {
  name: 'audiobookshelf',
  fields: ['absUrl', 'absLibraryId', 'absApiKey'],
  preserveIncomplete: ({ absUrl, absLibraryId }, importedAbsUrl) =>
    Boolean(importedAbsUrl && absUrl === importedAbsUrl && absLibraryId),
  async check({ absUrl, absLibraryId, absApiKey }) {
    const response = await fetchLibraries(absUrl, absApiKey, '/' + encodeURIComponent(absLibraryId));
    const library = libraryFrom(await response.json().catch(() => null));
    if (library.id !== absLibraryId || typeof library.mediaType !== 'string') {
      throw new ConfigurationError('config.json', 'absUrl', 'The server did not return the expected Audiobookshelf library.');
    }
    if (library.mediaType !== 'book') {
      throw new ConfigurationError('config.json', 'absLibraryId', 'Select an audiobook library. The selected library is a podcast or another media type.');
    }
  },
};
