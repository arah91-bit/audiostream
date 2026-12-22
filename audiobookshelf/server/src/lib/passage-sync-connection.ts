import {
  ConfigurationError,
  connectionUrlSetting,
  type ConfigurationSetting,
  type InstallationConnection,
} from './installation-configuration.js';

function optionalUrl(name: string): ConfigurationSetting {
  const setting = connectionUrlSetting(name, '');
  return {
    ...setting,
    parse: (value) => typeof value === 'string' && !value.trim() ? '' : setting.parse(value),
  };
}

function modelSetting(name: string, defaultValue: string): ConfigurationSetting {
  return {
    name,
    defaultValue,
    parse(value) {
      if (typeof value !== 'string' || !/^[\p{L}\d][\p{L}\d._:/-]{0,199}$/u.test(value.trim())) {
        throw new Error('Enter the model name shown by your local service.');
      }
      return value.trim();
    },
  };
}

export const passageSyncSettings: ConfigurationSetting[] = [
  {
    name: 'webReaderEnabled',
    defaultValue: 'true',
    parse(value) {
      if (value !== 'true' && value !== 'false') throw new Error('Choose whether to show the web reader.');
      return value;
    },
  },
  {
    name: 'passageSyncMode',
    defaultValue: 'coarse',
    parse(value) {
      if (value !== 'coarse' && value !== 'fine') throw new Error('Choose Coarse or Fine.');
      return value;
    },
  },
  optionalUrl('ollamaUrl'),
  modelSetting('ollamaModel', 'qwen3:4b-instruct'),
  optionalUrl('speechUrl'),
  {
    name: 'speechProvider',
    defaultValue: 'speaches',
    parse(value) {
      if (value !== 'speaches' && value !== 'pilot-voice') throw new Error('Choose Speaches or Pilot voice service.');
      return value;
    },
  },
  modelSetting('speechModel', 'Systran/faster-whisper-small'),
];

async function statusDocument(url: string, field: string, service: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'error' });
  } catch {
    throw new ConfigurationError('config.json', field, `AudioStream could not reach ${service}. Check the server address and port.`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ConfigurationError('config.json', field, `${service} returned HTTP ${response.status}. Check the server address and provider.`);
  }
  const document: unknown = await response.json().catch(() => null);
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new ConfigurationError('config.json', field, `${service} did not return the expected status. Use the service's base URL.`);
  }
  return document as Record<string, unknown>;
}

function hasModel(list: unknown[], key: string, name: string): boolean {
  return list.some((item: unknown) => item != null && typeof item === 'object' &&
    (item as Record<string, unknown>)[key] === name);
}

export const ollamaConnection: InstallationConnection = {
  name: 'ollama',
  optional: true,
  fields: ['ollamaUrl', 'ollamaModel'],
  checkIntervalMs: 60_000,
  async check({ ollamaUrl, ollamaModel }) {
    const { models } = await statusDocument(`${ollamaUrl}/api/tags`, 'ollamaUrl', 'Ollama');
    if (!Array.isArray(models)) {
      throw new ConfigurationError('config.json', 'ollamaUrl', 'Expected the Ollama model list. Use the Ollama base URL.');
    }
    const name = ollamaModel.slice(ollamaModel.lastIndexOf('/') + 1);
    const installedTag = name.includes(':') ? ollamaModel : `${ollamaModel}:latest`;
    if (!hasModel(models, 'name', installedTag) && !hasModel(models, 'model', installedTag)) {
      throw new ConfigurationError('config.json', 'ollamaModel', 'Ollama is reachable. Download the model in Ollama and use its exact name.');
    }
  },
};

export const speechConnection: InstallationConnection = {
  name: 'speech',
  optional: true,
  fields: ['speechUrl', 'speechProvider', 'speechModel'],
  checkIntervalMs: 60_000,
  async check({ speechUrl, speechProvider, speechModel }) {
    if (speechProvider === 'pilot-voice') {
      const health = await statusDocument(`${speechUrl}/health`, 'speechUrl', 'the pilot voice service');
      if (health.ok !== true || typeof health.model !== 'string' || !health.model) {
        throw new ConfigurationError('config.json', 'speechUrl', 'Expected the pilot voice service health response.');
      }
      return;
    }
    const { data } = await statusDocument(`${speechUrl}/v1/models`, 'speechUrl', 'Speaches');
    if (!Array.isArray(data)) {
      throw new ConfigurationError('config.json', 'speechUrl', 'Expected the Speaches model list. Enter the base URL without /v1.');
    }
    if (!hasModel(data, 'id', speechModel)) {
      throw new ConfigurationError('config.json', 'speechModel', 'Speaches is reachable. Download the speech model and use its exact name.');
    }
  },
};
