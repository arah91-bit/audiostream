import { continueAudibleGenre } from './audible-genre.js';
export interface SpokarrBook {
  asin: string;
  manual?: boolean;
  drama?: boolean;
  title: string;
  subtitle?: string | null;
  authors?: string[];
  narrators?: string[];
  minutes?: number | null;
  abridged?: boolean;
  release?: string | null;
  bitrateKbps?: number | null;
  audioFormat?: string | null;
  series?: { title: string; seq?: string | null }[];
  cover?: string | null;
  coverSmall?: string | null;
  language?: string | null;
  publisher?: string | null;
  summary?: string | null;
  genres?: string[];
  categories?: string[];
  rating?: number | null;
  region?: string | null;
  status?:
    | {
        state: string;
        absId?: string | null;
        progress?: number;
        requestId?: string;
      }
    | null;
}

export interface SpokarrDiscoverRow {
  id: string;
  title: string;
  items: SpokarrBook[];
}

export interface SpokarrRequest {
  id: string;
  asin: string;
  status:
    | 'pending'
    | 'downloading'
    | 'processing'
    | 'available'
    | 'declined'
    | 'not_found'
    | 'failed';
  progress: number;
  eta?: string;
  absId?: string | null;
  book?: SpokarrBook;
  release?: { title: string; size?: number; protocol?: string } | null;
  message?: { code?: string; params?: Record<string, unknown> } | null;
}

export interface ManualBook {
  title: string;
  author: string;
  narrator: string;
  requireNarrator: true;
  language: string;
  year: string;
  kind: 'drama' | 'audiobook';
  abridged: boolean;
}

export interface ManualRelease {
  guid: string;
  title: string;
  ok: boolean;
  size?: number;
  protocol?: string;
  plus: string[];
  minus: string[];
}

export class SpokarrHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'SpokarrHttpError';
  }
}

class SpokarrSession {
  private sessionCookie: string | null = null;
  private retryLoginAt = 0;
  private loginPromise: Promise<void> | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly adminUser: string,
    private readonly adminPass: string,
    private readonly timeoutMs: number
  ) {}

  matches(baseUrl: string, adminUser: string, adminPass: string): boolean {
    return this.baseUrl === baseUrl && this.adminUser === adminUser && this.adminPass === adminPass;
  }

  private async ensureSession(signal: AbortSignal): Promise<void> {
    if (this.sessionCookie) return;
    if (this.loginPromise) return this.loginPromise;
    if (Date.now() < this.retryLoginAt) throw new SpokarrHttpError(429, 'Spokarr service login is rate limited.');

    this.loginPromise = (async () => {
      if (!this.baseUrl || !this.adminUser || !this.adminPass) {
        throw new Error('The Spokarr connection is not configured.');
      }
      const res = await fetch(`${this.baseUrl}/api/auth/login`, {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: this.adminUser,
          password: this.adminPass,
        }),
      });
      void res.body?.cancel().catch(() => {});
      if (!res.ok) {
        if (res.status === 429) {
          const value = res.headers.get('retry-after');
          const seconds = value && /^\d+$/.test(value) ? Number(value) : NaN;
          const deadline = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(value ?? '');
          this.retryLoginAt = deadline > Date.now() ? deadline : Date.now() + 10 * 60_000;
        }
        throw new SpokarrHttpError(res.status, `Spokarr service login failed (${res.status})`);
      }
      const setCookie = res.headers.getSetCookie?.() ?? [];
      const rawCookie =
        setCookie.find((c) => c.startsWith('spokarr_session=')) ??
        res.headers.get('set-cookie') ??
        '';
      const match = rawCookie.match(/spokarr_session=([^;]+)/);
      if (!match) {
        throw new Error('Spokarr login did not return spokarr_session cookie');
      }
      this.sessionCookie = `spokarr_session=${match[1]}`;
    })().finally(() => {
      this.loginPromise = null;
    });

    return this.loginPromise;
  }

  async request<T>(
    path: string,
    init: RequestInit = {},
    signal = AbortSignal.timeout(this.timeoutMs),
    retried = false
  ): Promise<T> {
    await this.ensureSession(signal);
    const headers: Record<string, string> = {
      Cookie: this.sessionCookie ?? '',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.method && init.method !== 'GET' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      redirect: 'manual',
      signal,
      headers,
    });

    if (res.ok) return (await res.json()) as T;

    void res.body?.cancel().catch(() => {});
    if (res.status === 401 && !retried) {
      if (this.sessionCookie === headers.Cookie) this.sessionCookie = null;
      return this.request<T>(path, init, signal, true);
    }
    throw new SpokarrHttpError(res.status, `Spokarr API request failed (${res.status})`);
  }

  getBook(asin: string): Promise<SpokarrBook & { request?: SpokarrRequest | null }> {
    return this.request(`/api/book/${encodeURIComponent(asin)}`);
  }

  getRequests(): Promise<SpokarrRequest[]> {
    return this.request('/api/requests');
  }
}

export class SpokarrClient {
  private session: SpokarrSession;

  constructor(
    baseUrl: string,
    adminUser: string,
    adminPass: string,
    private readonly timeoutMs = 15_000,
  ) {
    this.session = new SpokarrSession(baseUrl, adminUser, adminPass, timeoutMs);
  }

  setConnection(baseUrl: string, adminUser: string, adminPass: string): void {
    if (!this.session.matches(baseUrl, adminUser, adminPass)) {
      this.session = new SpokarrSession(baseUrl, adminUser, adminPass, this.timeoutMs);
    }
  }

  manualRequests() {
    const session = this.session;
    return {
      search: (book: ManualBook) => session.request<ManualRelease[]>('/api/requests/manual/search', {
        method: 'POST', body: JSON.stringify(book),
      }),
      submit: (book: ManualBook, guid: string) => session.request<SpokarrRequest>('/api/requests/manual', {
        method: 'POST', body: JSON.stringify({ ...book, guid }),
      }),
      list: () => session.getRequests(),
    };
  }

  async search(
    query: string,
    limit = 50,
    options?: { genre?: string; continueGenre?: boolean }
  ): Promise<SpokarrBook[]> {
    const params = new URLSearchParams({
      limit: String(limit),
    });
    if (query) {
      params.set('q', query);
    }
    if (options?.genre) {
      params.set('genre', options.genre);
    }
    const session = this.session;
    const books = await session.request<SpokarrBook[]>(`/api/search?${params.toString()}`);
    if (!options?.genre || !options.continueGenre || query || !books.length) return books;
    try {
      const { region } = await session.request<{ region: string }>('/api/config');
      return await continueAudibleGenre(books, options.genre, region, AbortSignal.timeout(this.timeoutMs));
    } catch {
      return books;
    }
  }

  async discover(): Promise<SpokarrDiscoverRow[]> {
    return this.session.request<SpokarrDiscoverRow[]>('/api/discover');
  }

  async getBook(asin: string): Promise<SpokarrBook & { request?: SpokarrRequest | null }> {
    return this.session.getBook(asin);
  }

  async createAndApproveRequest(asin: string): Promise<SpokarrRequest> {
    const session = this.session;
    let req: SpokarrRequest | undefined;
    try {
      req = await session.request<SpokarrRequest>('/api/requests', {
        method: 'POST',
        body: JSON.stringify({ asin }),
      });
    } catch (err) {
      if (!(err instanceof SpokarrHttpError && err.status === 409)) {
        throw err;
      }
      const bookInfo = await session.getBook(asin);
      if (bookInfo.request) {
        req = bookInfo.request;
      } else if (bookInfo.status?.state === 'available') {
        return {
          id: bookInfo.status.requestId ?? `available-${asin}`,
          asin,
          status: 'available',
          progress: 100,
          absId: bookInfo.status.absId ?? null,
        };
      } else {
        const existing = (await session.getRequests()).find(
          (r) => r.asin === asin
        );
        if (!existing) {
          throw err;
        }
        req = existing;
      }
    }

    if (req.status === 'pending') {
      return session.request<SpokarrRequest>(
        `/api/requests/${encodeURIComponent(req.id)}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      );
    }
    return req;
  }

  async getRequests(): Promise<SpokarrRequest[]> {
    return this.session.getRequests();
  }
}
