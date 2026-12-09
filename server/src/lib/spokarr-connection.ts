import { SpokarrClient, SpokarrHttpError } from '../clients/spokarr.js';
import {
  ConfigurationError,
  connectionUrlSetting,
  type ConfigurationSetting,
  type InstallationConnection,
} from './installation-configuration.js';

function credential(name: string, defaultValue: string): ConfigurationSetting {
  return {
    name,
    file: 'secrets.json',
    defaultValue,
    parse(value) {
      if (typeof value !== 'string' || value.length > 2048) {
        throw new Error('Enter a text value up to 2048 characters.');
      }
      return value;
    },
  };
}

export function spokarrSettings(url: string, username: string, password: string): ConfigurationSetting[] {
  return [
    connectionUrlSetting('spokarrUrl', url),
    credential('spokarrAdminUser', username),
    credential('spokarrAdminPass', password),
  ];
}

// Health checks poll the same installation repeatedly. Keep its authenticated
// session and login cooldown until the configured endpoint or credentials change.
const healthClient = new SpokarrClient('', '', '', 5000);

export const spokarrConnection: InstallationConnection = {
  name: 'spokarr',
  optional: true,
  fields: ['spokarrUrl', 'spokarrAdminUser', 'spokarrAdminPass'],
  async check({ spokarrUrl, spokarrAdminUser, spokarrAdminPass }) {
    try {
      healthClient.setConnection(spokarrUrl, spokarrAdminUser, spokarrAdminPass);
      if (!Array.isArray(await healthClient.getRequests())) {
        throw new Error('Unexpected Spokarr response');
      }
    } catch (error) {
      if (error instanceof SpokarrHttpError && [401, 403].includes(error.status)) {
        throw new ConfigurationError(
          'secrets.json', 'spokarrAdminPass', 'Spokarr rejected the service credentials. Check the username, password and account permissions.'
        );
      }
      const unavailable = error instanceof TypeError ||
        (error instanceof Error && error.name === 'TimeoutError') ||
        (error instanceof SpokarrHttpError && error.status >= 500);
      const message = unavailable
        ? 'AudioStream could not reach a working Spokarr server. Check its address and availability.'
        : 'Spokarr did not return a valid service session and request list. Check the server address and API.';
      throw new ConfigurationError('config.json', 'spokarrUrl', message);
    }
  },
};
