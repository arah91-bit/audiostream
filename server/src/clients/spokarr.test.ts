import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpokarrClient } from './spokarr.js';

describe('SpokarrClient.createAndApproveRequest', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches to an existing downloading request when POST /api/requests returns 409 already_requested', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'set-cookie': 'spokarr_session=sess123; Path=/; HttpOnly' },
        });
      }
      if (url.endsWith('/api/requests') && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'already_requested' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/book/B0GTRMZS3D')) {
        return new Response(
          JSON.stringify({
            asin: 'B0GTRMZS3D',
            title: 'A Conspiracy of Charming Monsters',
            request: {
              id: 'req-42',
              asin: 'B0GTRMZS3D',
              status: 'downloading',
              progress: 35,
              absId: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new SpokarrClient('http://spokarr.test', 'admin', 'pass');
    const result = await client.createAndApproveRequest('B0GTRMZS3D');

    expect(result).toMatchObject({
      id: 'req-42',
      asin: 'B0GTRMZS3D',
      status: 'downloading',
      progress: 35,
    });
  });

  it('approves an existing pending request when POST /api/requests returns 409 already_requested', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'set-cookie': 'spokarr_session=sess123; Path=/; HttpOnly' },
        });
      }
      if (url.endsWith('/api/requests') && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'already_requested' }), {
          status: 409,
        });
      }
      if (url.endsWith('/api/book/B002V02KM8')) {
        return new Response(
          JSON.stringify({
            asin: 'B002V02KM8',
            title: 'Valiant',
            request: null,
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/requests') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify([
            {
              id: 'req-99',
              asin: 'B002V02KM8',
              status: 'pending',
              progress: 0,
            },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/requests/req-99/approve') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'req-99',
            asin: 'B002V02KM8',
            status: 'downloading',
            progress: 0,
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new SpokarrClient('http://spokarr.test', 'admin', 'pass');
    const result = await client.createAndApproveRequest('B002V02KM8');

    expect(result).toMatchObject({
      id: 'req-99',
      asin: 'B002V02KM8',
      status: 'downloading',
    });
  });

  it('returns an available synthetic request when POST /api/requests returns 409 and book is already in ABS', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'set-cookie': 'spokarr_session=sess123; Path=/; HttpOnly' },
        });
      }
      if (url.endsWith('/api/requests') && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'already_requested' }), {
          status: 409,
        });
      }
      if (url.endsWith('/api/book/B002V02KM8')) {
        return new Response(
          JSON.stringify({
            asin: 'B002V02KM8',
            title: 'Valiant',
            status: { state: 'available', absId: 'abs-valiant-1' },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new SpokarrClient('http://spokarr.test', 'admin', 'pass');
    const result = await client.createAndApproveRequest('B002V02KM8');

    expect(result).toMatchObject({
      asin: 'B002V02KM8',
      status: 'available',
      progress: 100,
      absId: 'abs-valiant-1',
    });
  });
});
