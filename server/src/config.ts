import crypto from 'node:crypto';

export interface AppConfig {
  port: number;
  nodeEnv: string;
  listenerUrl?: string;
  absUrl: string;
  absSessionServer?: () => string;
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
  const secret =
    env('SESSION_SECRET') || crypto.randomBytes(32).toString('hex');

  return {
    port: Number(env('PORT', '5058')) || 5058,
    nodeEnv: env('NODE_ENV', 'development'),
    absUrl: env('ABS_URL', 'http://audiobookshelf:80').replace(/\/+$/, ''),
    absLibraryId: env('ABS_LIBRARY_ID', 'e5f1c743-dd7e-4ac9-878e-0f7438c7ca2b'),
    spokarrUrl: env('SPOKARR_URL', 'http://spokarr:5057').replace(/\/+$/, ''),
    spokarrAdminUser: env('SPOKARR_ADMIN_USER'),
    spokarrAdminPass: env('SPOKARR_ADMIN_PASS'),
    sessionSecret: secret,
    pushbulletApiKey: env('PUSHBULLET_API_KEY'),
    dbPath: env('DB_PATH', './data/audiostream.db'),
  };
}
