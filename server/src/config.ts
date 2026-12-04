import crypto from 'node:crypto';
import { existsSync } from 'node:fs';

export interface AppConfig {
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
  return {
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
