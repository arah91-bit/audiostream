import { ConfigurationError, type ConfigurationSetting, type InstallationConnection } from './installation-configuration.js';

const API = 'https://api.pushbullet.com/v2';

export function pushbulletSetting(defaultValue: string): ConfigurationSetting {
  return {
    name: 'pushbulletApiKey',
    file: 'secrets.json',
    defaultValue,
    parse(value) {
      if (typeof value !== 'string' || !/^[!-~]{0,4096}$/.test(value.trim())) {
        throw new Error('Enter a Pushbullet access token, or an empty string to disable alerts.');
      }
      return value.trim();
    },
  };
}

export const pushbulletConnection: InstallationConnection = {
  name: 'pushbullet',
  fields: ['pushbulletApiKey'],
  optional: true,
  checkIntervalMs: 60_000,
  async check({ pushbulletApiKey }) {
    let response: Response;
    try {
      response = await fetch(`${API}/users/me`, {
        headers: { 'Access-Token': pushbulletApiKey },
        signal: AbortSignal.timeout(3500),
        redirect: 'error',
      });
    } catch {
      throw new ConfigurationError('secrets.json', 'pushbulletApiKey', 'Could not reach the Pushbullet API to check this key.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const message = [401, 403].includes(response.status)
        ? 'Pushbullet rejected this access token.'
        : `Pushbullet returned HTTP ${response.status} while checking the access token.`;
      throw new ConfigurationError('secrets.json', 'pushbulletApiKey', message);
    }
    const body = await response.json().catch(() => null);
    if (!body || typeof body.iden !== 'string') {
      throw new ConfigurationError('secrets.json', 'pushbulletApiKey', 'Pushbullet did not return the expected user account.');
    }
  },
};
