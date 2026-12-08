import type { ConfigurationSetting } from './installation-configuration.js';

const providers = ['audiobookshelf', 'audible', 'spokarr', 'audiobookdb', 'audnexus', 'hardcover', 'librivox'];
export const seriesMetadataSources: ConfigurationSetting = {
  name: 'seriesMetadataSources',
  defaultValue: 'all',
  parse(value) {
    if (value === 'all') return value;
    if (typeof value === 'string') {
      const selected = [...new Set(value.split(',').map(name => name.trim().toLowerCase()))];
      if (selected.every(name => providers.includes(name))) return selected.join(',');
    }
    throw new Error('Select all or comma-separated series catalogs: ' + providers.join(', '));
  },
};
