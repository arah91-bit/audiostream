import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  delete window.AudioStreamAndroid;
  delete window.AudioStreamIOS;
  delete window.completeAndroidRequest;
  delete window.updateAndroidPlayback;
  delete window.updateAndroidForeground;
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

  it('reports Activity backgrounding even while the Android WebView is still visible', async () => {
    let foreground = true;
    const { isListenerVisible, subscribeAndroidForeground } = await connectAndroid();
    window.AudioStreamAndroid!.foreground = () => foreground;
    const listener = vi.fn();
    const unsubscribe = subscribeAndroidForeground(listener);
    expect(isListenerVisible()).toBe(true);

    foreground = false;
    window.updateAndroidForeground?.(false);
    expect(isListenerVisible()).toBe(false);
    expect(listener).toHaveBeenLastCalledWith(false);

    foreground = true;
    window.updateAndroidForeground?.(true);
    expect(isListenerVisible()).toBe(true);
    expect(listener).toHaveBeenLastCalledWith(true);
    unsubscribe();
  });

  it('signs out of the native listening session when the web settings request it', async () => {
    const { fetchForListener, request, signOut } = await connectAndroid();
    const response = await fetchForListener('/api/auth/logout', { method: 'POST' });
    expect(response.ok).toBe(true);
    expect(signOut).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('iPhone listener transport', () => {
  it('routes requests to the native session and cancels them on abort', async () => {
    const request = vi.fn();
    const abort = vi.fn();
    const fetch = vi.spyOn(window, 'fetch');
    window.AudioStreamIOS = {
      request,
      abort,
      signOut: vi.fn(),
      signIn: vi.fn(),
      changeServer: vi.fn(),
      playback: () => '',
      identity: () => '{"id":"listener-a"}',
      openBook: vi.fn(),
      openSession: vi.fn(),
      control: vi.fn(),
      readOfflineValue: vi.fn(),
      rememberOfflineValue: vi.fn(),
      writeOfflineValue: vi.fn(),
    };
    const { fetchForListener } = await import('./androidListener');

    const pending = fetchForListener('/api/auth/me', {});
    const [id] = request.mock.calls[0];
    expect(request).toHaveBeenCalledWith(id, 'GET', '/api/auth/me', '');
    window.completeAndroidRequest?.(id, 401, '{"error":"Sign in again to reconnect"}');
    expect((await pending).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();

    const controller = new AbortController();
    const cancelled = fetchForListener('/api/library', { signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toHaveProperty('name', 'AbortError');
    expect(abort).toHaveBeenCalledWith(request.mock.calls[1][0]);
  });
});
