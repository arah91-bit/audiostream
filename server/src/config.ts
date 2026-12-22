import crypto from 'node:crypto';
import { existsSync } from 'node:fs';

export interface PersonalImportConfig {
  remoteDirectory: string;
  completedDirectory: string;
}

function ebookMapping(prefix: string): PersonalImportConfig | undefined {
  const remoteDirectory = env(prefix + '_REMOTE_DIRECTORY').replace(/\/+$/, '');
  const completedDirectory = env(prefix + '_COMPLETED_DIRECTORY').replace(/\/+$/, '');
  if (!remoteDirectory && !completedDirectory) return;
  if (!remoteDirectory.startsWith('/') || !completedDirectory.startsWith('/')) {
    throw new Error('Ebook downloader mappings require two absolute directory paths');
  }
  return { remoteDirectory, completedDirectory };
}

export interface AppConfig {
  mode?: 'auto' | 'standalone' | 'migration';
  mediaDir?: string;
  independentSpokarr?: boolean;
  personalTorrentImport?: PersonalImportConfig;
  sabnzbdImport?: PersonalImportConfig;
  port: number;
  nodeEnv: string;
  listenerUrl?: string;
  absUrl: string;
  absSessionServer?: () => string;
  legacyAbsSessionServer?: string;
  absLibraryId: string;
  spokarrUrl: string;
  spokarrAdminUser: string;
  spokarrAdminPass: string;
  sessionSecret: string;
  pushbulletApiKey: string;
  dbPath: string;
}

function env(name: string, fallback = ''): string {
  return (process.env[name] ?? fallback).trim();
}

export function loadConfig(): AppConfig {
  const mode = env('AUDIOSTREAM_MODE') || 'auto';
  if (!['auto', 'standalone', 'migration'].includes(mode)) throw new Error('Unknown AUDIOSTREAM_MODE');
  return {
    mode: mode as AppConfig['mode'],
    mediaDir: env('AUDIOSTREAM_MEDIA_DIR') || '/media/audiobooks',
    independentSpokarr: env('AUDIOSTREAM_INDEPENDENT_SPOKARR') === 'true',
    personalTorrentImport: ebookMapping('PERSONAL_TORRENT'),
    sabnzbdImport: ebookMapping('PERSONAL_NZB'),
    port: Number(env('PORT', '5058')) || 5058,
    nodeEnv: env('NODE_ENV', 'development'),
    absUrl: '',
    absLibraryId: '',
    spokarrUrl: '',
    spokarrAdminUser: '',
    spokarrAdminPass: '',
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    pushbulletApiKey: '',
    dbPath: env('DB_PATH', './data/audiostream.db'),
  };
}

export function loadLegacyInstallationSettings(dbPath: string): Record<string, string> {
  // The previous release used these implicit values when the env vars were unset.
  const hasLegacyDatabase = dbPath !== ':memory:' && existsSync(dbPath);
  const values = {
    absUrl: env('ABS_URL', hasLegacyDatabase ? 'http://audiobookshelf:80' : ''),
    absLibraryId: env('ABS_LIBRARY_ID', hasLegacyDatabase ? 'e5f1c743-dd7e-4ac9-878e-0f7438c7ca2b' : ''),
    spokarrUrl: env('SPOKARR_URL', hasLegacyDatabase ? 'http://spokarr:5057' : ''),
    spokarrAdminUser: env('SPOKARR_ADMIN_USER'),
    spokarrAdminPass: env('SPOKARR_ADMIN_PASS'),
    sessionSecret: env('SESSION_SECRET'),
    pushbulletApiKey: env('PUSHBULLET_API_KEY'),
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));
}
