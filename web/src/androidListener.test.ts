import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  delete window.AudioStreamAndroid;
  delete window.completeAndroidRequest;
  delete window.updateAndroidPlayback;
  vi.restoreAllMocks();
  vi.resetModules();
});

async function connectAndroid() {
  const request = vi.fn();
  const signOut = vi.fn();
  window.AudioStreamAndroid = {
    request,
    signOut,
    signIn: vi.fn(),
    changeServer: vi.fn(),
    playback: () => '',
    identity: () => '',
    openBook: vi.fn(),
    control: vi.fn(),
  };
  return { request, signOut, ...await import('./androidListener') };
}

describe('Android listener transport', () => {
  it('uses the Android session for a web queue edit and keeps its response status', async () => {
    const { fetchForListener, request } = await connectAndroid();
    const pending = fetchForListener('/api/queue', { method: 'PUT', body: '{"items":[]}' });
    const [id] = request.mock.calls[0];
    expect(request).toHaveBeenCalledWith(id, 'PUT', '/api/queue', '{"items":[]}');
    window.completeAndroidRequest?.(id, 409, '{"error":"Sign in to the original listener account"}');
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Sign in to the original listener account' });
  });

  it('signs out of the native listening session when the web settings request it', async () => {
    const { fetchForListener, request, signOut } = await connectAndroid();
    const response = await fetchForListener('/api/auth/logout', { method: 'POST' });
    expect(response.ok).toBe(true);
    expect(signOut).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });
});
