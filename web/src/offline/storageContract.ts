export const offlineStorage = {
  AUDIO_CACHE_PREFIX: 'audiostream-audio-v2:',
  IDB_NAME: 'audiostream-offline-v1',
  IDB_STORE: 'kv',
  LAST_USER_KEY: 'audiostream:offline:last-user',
  SNAPSHOT_KEY_PREFIX: 'audiostream:offline:snapshot:',
} as const;

export interface OfflineWorkerManifest {
  cacheName: string;
  assets: Record<string, string>;
  storage: typeof offlineStorage;
}
