import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export interface MultipartImportConfig {
  absUrl: string;
  absToken: string;
  stagingLibraryId: string;
  targetLibraryId: string;
  stagingDirectory: string;
  targetDirectory: string;
  absTargetDirectory: string;
  spokarrUrl: string;
  spokarrAdminUser: string;
  spokarrAdminPass: string;
}

export interface AudioImportConfig {
  stagingDirectory: string;
  targetDirectory: string;
  absTargetDirectory: string;
}

export interface PersonalImportConfig extends AudioImportConfig {
  completedDirectory: string;
  remoteDirectory: string;
}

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
  multipart?: MultipartImportConfig;
  librivoxImport?: AudioImportConfig;
  torboxImport?: AudioImportConfig;
  personalTorrentImport?: PersonalImportConfig;
  sabnzbdImport?: PersonalImportConfig;
}

function env(name: string, fallback = ''): string {
  return (process.env[name] ?? fallback).trim();
}

function multipartImportConfig(): MultipartImportConfig | undefined {
  const settings = {
    absUrl: env('MULTIPART_ABS_URL'),
    absToken: env('MULTIPART_ABS_API_KEY'),
    stagingLibraryId: env('MULTIPART_STAGING_LIBRARY_ID'),
    targetLibraryId: env('MULTIPART_TARGET_LIBRARY_ID'),
    stagingDirectory: env('MULTIPART_WORK_DIRECTORY'),
    targetDirectory: env('MULTIPART_TARGET_DIRECTORY'),
    absTargetDirectory: env('MULTIPART_ABS_TARGET_DIRECTORY'),
    spokarrUrl: env('MULTIPART_SPOKARR_URL'),
    spokarrAdminUser: env('MULTIPART_SPOKARR_USER'),
    spokarrAdminPass: env('MULTIPART_SPOKARR_PASSWORD'),
  };
  const values = Object.values(settings);
  if (values.every((value) => !value)) return undefined;
  if (values.some((value) => !value)) throw new Error('Set all MULTIPART_ import settings to enable staging.');
  if (settings.stagingLibraryId === settings.targetLibraryId) {
    throw new Error('Multipart staging and target libraries must be distinct.');
  }
  if (![settings.stagingDirectory, settings.targetDirectory, settings.absTargetDirectory].every(isAbsolute)) {
    throw new Error('Multipart import directories must use absolute paths.');
  }
  return settings;
}

export type LibrivoxImportConfig = AudioImportConfig;

function audioImportConfig(provider: 'LIBRIVOX' | 'TORBOX' | 'PERSONAL_TORRENT' | 'PERSONAL_NZB'): AudioImportConfig | undefined {
  const settings = {
    stagingDirectory: env(`${provider}_WORK_DIRECTORY`),
    targetDirectory: env(`${provider}_TARGET_DIRECTORY`),
    absTargetDirectory: env(`${provider}_ABS_TARGET_DIRECTORY`),
  };
  const paths = Object.values(settings);
  if (paths.every((value) => !value)) return undefined;
  if (!paths.every(isAbsolute)) throw new Error(`Set all ${provider}_ import directories to absolute paths.`);
  return settings;
}

export function personalImportConfig(provider: 'PERSONAL_TORRENT' | 'PERSONAL_NZB'): PersonalImportConfig | undefined {
  const audio = audioImportConfig(provider);
  const completedDirectory = env(`${provider}_COMPLETED_DIRECTORY`);
  const remoteDirectory = env(`${provider}_REMOTE_DIRECTORY`);
  if (!audio && !completedDirectory && !remoteDirectory) return undefined;
  if (!audio || !isAbsolute(completedDirectory) || !isAbsolute(remoteDirectory)) {
    throw new Error(`Set all ${provider}_ import directories to absolute paths.`);
  }
  return { ...audio, completedDirectory, remoteDirectory };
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
    multipart: multipartImportConfig(),
    librivoxImport: audioImportConfig('LIBRIVOX'),
    torboxImport: audioImportConfig('TORBOX'),
    personalTorrentImport: personalImportConfig('PERSONAL_TORRENT'),
    sabnzbdImport: personalImportConfig('PERSONAL_NZB'),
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
