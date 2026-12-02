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

export class SpokarrClient {
  private sessionCookie: string | null = null;
  private loginPromise: Promise<void> | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly adminUser: string,
    private readonly adminPass: string
  ) {}

  private async ensureSession(force = false): Promise<void> {
    if (this.sessionCookie && !force) return;
    if (this.loginPromise) return this.loginPromise;

    this.loginPromise = (async () => {
      if (!this.adminUser || !this.adminPass) {
        throw new Error('SPOKARR_ADMIN_USER / SPOKARR_ADMIN_PASS not configured');
      }
      const res = await fetch(`${this.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: this.adminUser,
          password: this.adminPass,
        }),
      });
      if (!res.ok) {
        throw new Error(`Spokarr admin login failed (${res.status})`);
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

  private async request<T>(
    path: string,
    init: RequestInit = {},
    retried = false
  ): Promise<T> {
    await this.ensureSession(false);
    const headers: Record<string, string> = {
      Cookie: this.sessionCookie ?? '',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.method && init.method !== 'GET' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    if (res.status === 401 && !retried) {
      await this.ensureSession(true);
      return this.request<T>(path, init, true);
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new SpokarrHttpError(
        res.status,
        `Spokarr ${path} failed (${res.status}): ${body}`
      );
    }
    return (await res.json()) as T;
  }

  async search(
    query: string,
    limit = 50,
    options?: { genre?: string }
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
    return this.request<SpokarrBook[]>(`/api/search?${params.toString()}`);
  }

  async discover(): Promise<SpokarrDiscoverRow[]> {
    return this.request<SpokarrDiscoverRow[]>('/api/discover');
  }

  async getBook(asin: string): Promise<SpokarrBook & { request?: SpokarrRequest | null }> {
    return this.request<SpokarrBook & { request?: SpokarrRequest | null }>(
      `/api/book/${encodeURIComponent(asin)}`
    );
  }

  async createAndApproveRequest(asin: string): Promise<SpokarrRequest> {
    let req: SpokarrRequest | undefined;
    try {
      req = await this.request<SpokarrRequest>('/api/requests', {
        method: 'POST',
        body: JSON.stringify({ asin }),
      });
    } catch (err) {
      if (!(err instanceof SpokarrHttpError && err.status === 409)) {
        throw err;
      }
      const bookInfo = await this.getBook(asin);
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
        const existing = (await this.getRequests()).find(
          (r) => r.asin === asin
        );
        if (!existing) {
          throw err;
        }
        req = existing;
      }
    }

    if (req.status === 'pending') {
      return this.request<SpokarrRequest>(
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
    return this.request<SpokarrRequest[]>('/api/requests');
  }
}
