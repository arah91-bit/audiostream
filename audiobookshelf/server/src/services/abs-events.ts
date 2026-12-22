import { io } from 'socket.io-client';
import type { ListeningEvent } from '@audiostream/shared';

type EventListener = (event: ListeningEvent) => void;
type Subscriber = { send: EventListener; end: () => void };
type Connection = {
  userId: string;
  accessToken: string;
  subscribe: (subscriber: Subscriber) => () => void;
  stop: () => void;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function accessLifetime(token: string): number {
  // Limit the lifetime of open streams and let the next HTTP request refresh expired access.
  const maxLifetime = 15 * 60_000;
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return typeof exp === 'number' && Number.isFinite(exp)
      ? Math.min(maxLifetime, Math.max(1000, exp * 1000 - Date.now()))
      : maxLifetime;
  } catch {
    return maxLifetime;
  }
}

export class AbsEvents {
  private connections = new Map<string, Connection>();

  constructor(
    private readonly settings: () => Readonly<Record<string, string>>,
    private readonly onImport?: (userId: string, absToken: string) => void
  ) {}

  subscribe(userId: string, accessToken: string, subscriber: Subscriber): () => void {
    const { absUrl, absLibraryId } = this.settings();
    const key = JSON.stringify([absUrl, absLibraryId, userId, accessToken]);
    const existing = this.connections.get(key);
    if (existing) return existing.subscribe(subscriber);

    const { origin, pathname } = new URL(absUrl);
    const socket = io(origin, {
      path: `${pathname.replace(/\/$/, '')}/socket.io`,
      autoConnect: false,
      forceNew: true,
    });

    const subscribers = new Set<Subscriber>();
    let authenticated = false;
    let stopped = false;
    let authTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    const lifetime = setTimeout(() => stop(), accessLifetime(accessToken));
    lifetime.unref();

    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(authTimer);
      clearTimeout(reconnectTimer);
      clearTimeout(lifetime);
      socket.removeAllListeners();
      socket.disconnect();
      this.connections.delete(key);
      for (const client of subscribers) client.end();
      subscribers.clear();
    };

    const broadcast: EventListener = (event) => {
      if (!authenticated) return;
      for (const client of subscribers) client.send(event);
    };

    socket.on('connect', () => {
      authTimer = setTimeout(stop, 5000);
      authTimer.unref();
      socket.emit('auth', accessToken);
    });
    socket.on('init', (payload: unknown) => {
      if (record(payload).userId !== userId) {
        stop();
        return;
      }
      clearTimeout(authTimer);
      authenticated = true;
      broadcast({ type: 'resync' });
      this.onImport?.(userId, accessToken);
    });
    socket.on('auth_failed', stop);
    socket.on('disconnect', () => {
      authenticated = false;
      clearTimeout(authTimer);
      if (!socket.active) {
        reconnectTimer = setTimeout(() => socket.connect(), 1000);
        reconnectTimer.unref();
      }
    });

    socket.on('user_item_progress_updated', (payload: unknown) => {
      const { sessionId, data } = record(payload);
      const { userId: owner, libraryItemId, episodeId, currentTime, lastUpdate, isFinished } = record(data);
      if ((owner !== undefined && owner !== userId) || episodeId || typeof libraryItemId !== 'string' ||
        typeof currentTime !== 'number' || !Number.isFinite(currentTime) || currentTime < 0 ||
        typeof lastUpdate !== 'number' || !Number.isFinite(lastUpdate) || lastUpdate <= 0 ||
        typeof isFinished !== 'boolean') return;
      broadcast({
        type: 'progress',
        libraryItemId,
        currentTime,
        lastUpdate,
        isFinished,
        ...(typeof sessionId === 'string' ? { sessionId } : {}),
      });
    });

    socket.on('user_updated', (payload: unknown) => {
      if (record(payload).id === userId) broadcast({ type: 'resync' });
    });

    for (const event of ['item_added', 'items_added', 'item_updated', 'items_updated']) {
      socket.on(event, (payload: unknown) => {
        if (!authenticated) return;
        const items = Array.isArray(payload) ? payload : [payload];
        if (!items.some((item) => record(item).libraryId === absLibraryId)) return;
        if (event.endsWith('_added')) this.onImport?.(userId, accessToken);
        broadcast({ type: 'library' });
      });
    }

    const addSubscriber = (client: Subscriber) => {
      subscribers.add(client);
      if (authenticated) client.send({ type: 'resync' });
      return () => {
        subscribers.delete(client);
        if (subscribers.size === 0) stop();
      };
    };

    this.connections.set(key, { userId, accessToken, subscribe: addSubscriber, stop });
    const unsubscribe = addSubscriber(subscriber);
    socket.connect();
    return unsubscribe;
  }

  disconnectSession(userId: string, accessTokens?: string[]): void {
    for (const connection of this.connections.values()) {
      if (connection.userId === userId && (!accessTokens || accessTokens.includes(connection.accessToken))) {
        connection.stop();
      }
    }
  }

  close(): void {
    for (const connection of this.connections.values()) connection.stop();
  }
}
