import type { AuthUser, PlaybackSession } from '@audiostream/shared';

export interface AndroidPlayback {
  itemId: string;
  position: number;
  positionChangedAt?: number;
  playing: boolean;
  fromDownload?: boolean;
  starting?: boolean;
  speed?: number;
  sleepUntil?: number;
  sleepChapterEnd?: number;
  finished: boolean;
  error: string | null;
  session?: PlaybackSession;
}

interface AndroidListener {
  request: (id: number, method: string, path: string, body: string) => void;
  signOut: () => void;
  signIn: () => void;
  changeServer: () => void;
  playback: () => string;
  identity: () => string;
  serverConnected?: (connected: boolean) => void;
  openAt?: (itemId: string, title: string, autoPlay: boolean, connected: boolean, time: number, changedAt: number) => void;
  openBook?: (itemId: string, title: string, autoPlay: boolean, connected: boolean) => void;
  openPlayback?: (session: string, autoPlay: boolean, connected: boolean) => void;
  mirrorPosition?: (itemId: string, time: number, changedAt: number) => void;
  setSkipIntervals?: (itemId: string, back: number, forward: number) => void;
  takeShowPlayer?: () => boolean;
  control: (itemId: string, command: string, value: number) => void;
}

interface IOSListener extends AndroidListener {
  openSession: (session: PlaybackSession, autoPlay: boolean) => void;
  abort: (id: number) => void;
  readOfflineValue: (key: string) => string | null;
  rememberOfflineValue: (key: string, value: string) => void;
  writeOfflineValue: (key: string, value: string) => void;
}

declare global {
  interface Window {
    AudioStreamAndroid?: AndroidListener;
    AudioStreamIOS?: IOSListener;
    completeAndroidRequest?: (id: number, status: number, body: string) => void;
    handleAndroidBack?: () => boolean;
    updateAndroidPlayback?: (state: AndroidPlayback | { stopped: true; itemId: string }) => void;
  }
}

export const iosListener = typeof window === 'undefined' ? undefined : window.AudioStreamIOS;

// The existing packaged-listener interface is shared by both native apps.
export const nativeListener = typeof window === 'undefined' ? undefined : iosListener ?? window.AudioStreamAndroid;

export function readAndroidIdentity(): AuthUser | null {
  const stored = nativeListener?.identity();
  return stored ? JSON.parse(stored) : null;
}

export function readAndroidPlayback(): AndroidPlayback | undefined {
  const state = nativeListener?.playback();
  return state ? JSON.parse(state) : undefined;
}

const playbackEvents = new EventTarget();

export function subscribeAndroidPlayback(listener: (state: AndroidPlayback) => void) {
  const update = (event: Event) => listener((event as CustomEvent<AndroidPlayback>).detail);
  playbackEvents.addEventListener('playback', update);
  return () => playbackEvents.removeEventListener('playback', update);
}

export function subscribeAndroidStop(listener: (itemId: string) => void) {
  const stop = (event: Event) => listener((event as CustomEvent<string>).detail);
  playbackEvents.addEventListener('stop', stop);
  return () => playbackEvents.removeEventListener('stop', stop);
}

let nextRequest = 0;
const pending = new Map<number, (response: Response) => void>();
if (nativeListener) {
  window.updateAndroidPlayback = (state) => {
    if ('stopped' in state) playbackEvents.dispatchEvent(new CustomEvent('stop', { detail: state.itemId }));
    else playbackEvents.dispatchEvent(new CustomEvent('playback', { detail: state }));
  };
  window.completeAndroidRequest = (id, status, body) => {
    const callback = pending.get(id);
    pending.delete(id);
    callback?.(new Response(status === 204 || status === 205 ? null : body, { status }));
  };
}

export function fetchForListener(path: string, options: RequestInit): Promise<Response> {
  const method = options.method ?? 'GET';
  if (!nativeListener || (!iosListener && method === 'GET')) return fetch(path, options);
  if (path === '/api/auth/logout') {
    nativeListener.signOut();
    return Promise.resolve(new Response('{"ok":true}'));
  }
  return new Promise((resolve, reject) => {
    const id = ++nextRequest;
    const signal = options.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      pending.delete(id);
      iosListener?.abort(id);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    pending.set(id, (response) => {
      signal?.removeEventListener('abort', abort);
      resolve(response);
    });
    try {
      nativeListener.request(id, method, path, typeof options.body === 'string' ? options.body : '');
    } catch (error) {
      signal?.removeEventListener('abort', abort);
      pending.delete(id);
      reject(error);
    }
  });
}
