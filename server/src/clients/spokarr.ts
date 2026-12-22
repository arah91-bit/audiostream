export interface SpokarrBook {
  asin: string;
  title: string;
  subtitle?: string | null;
  authors?: string[];
  narrators?: string[];
  minutes?: number | null;
  abridged?: boolean;
  release?: string | null;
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
  message?: { code?: string; params?: Record<string, unknown> } | null;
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
  private loginPromise: Promise<void> | null = null;
  private loginRetryAt = 0;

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
    if (Date.now() < this.loginRetryAt) {
      throw new SpokarrHttpError(429, 'Spokarr service login is temporarily rate limited');
    }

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
      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after')?.trim() ?? '';
        const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        this.loginRetryAt = Date.now() + (Number.isFinite(delay) && delay > 0 ? delay : 60_000);
      }
      if (!res.ok) {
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
  private candidate?: SpokarrSession;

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
      this.session = this.candidate?.matches(baseUrl, adminUser, adminPass)
        ? this.candidate
        : new SpokarrSession(baseUrl, adminUser, adminPass, this.timeoutMs);
      this.candidate = undefined;
    }
  }

  async checkConnection(baseUrl: string, adminUser: string, adminPass: string): Promise<void> {
    let session = this.session;
    if (!session.matches(baseUrl, adminUser, adminPass)) {
      if (!this.candidate?.matches(baseUrl, adminUser, adminPass)) {
        this.candidate = new SpokarrSession(baseUrl, adminUser, adminPass, this.timeoutMs);
      }
      session = this.candidate;
    }
    const requests = await session.request<unknown>('/api/requests', {}, AbortSignal.timeout(5000));
    if (!Array.isArray(requests)) throw new Error('Unexpected Spokarr response');
  }

  async search(
    query: string,
    limit = 50,
    options?: { genre?: string; timeoutMs?: number }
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
    return this.session.request<SpokarrBook[]>(
      `/api/search?${params.toString()}`,
      {},
      options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
    );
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
