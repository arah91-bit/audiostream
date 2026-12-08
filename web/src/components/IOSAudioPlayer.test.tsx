import { act, render } from '@testing-library/react';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { PlaybackSession } from '@audiostream/shared';
import { AudioPlayer } from './AudioPlayer';

vi.hoisted(() => {
  window.AudioStreamIOS = {
    request: vi.fn(),
    abort: vi.fn(),
    signOut: vi.fn(),
    signIn: vi.fn(),
    changeServer: vi.fn(),
    playback: () => '',
    identity: () => '',
    openBook: vi.fn(),
    openSession: vi.fn(),
    control: vi.fn(),
    readOfflineValue: vi.fn(),
    rememberOfflineValue: vi.fn(),
    writeOfflineValue: vi.fn(),
  };
});

afterAll(() => {
  delete window.AudioStreamIOS;
  delete window.updateAndroidPlayback;
  delete window.completeAndroidRequest;
});

const session: PlaybackSession = {
  sessionId: 'ios-session',
  libraryItemId: 'item-1',
  title: 'An Audiobook',
  authorName: 'An Author',
  narratorName: 'A Narrator',
  duration: 100,
  currentTime: 0,
  coverUrl: '/api/covers/item-1',
  chapters: [],
  tracks: [{ index: 0, ino: 'track-1', startOffset: 0, duration: 100, mimeType: 'audio/mpeg', streamUrl: '/api/player/stream/item-1/track-1' }],
};

describe('iPhone acquisition playback', () => {
  it('acknowledges autoplay only when native audio starts', () => {
    const onAudioStarted = vi.fn();
    render(
      <AudioPlayer session={session} autoPlay canAutoplay={() => true}
        onClose={vi.fn()} onAudioStarted={onAudioStarted} />
    );
    expect(window.AudioStreamIOS?.openSession).toHaveBeenCalledWith(session, true, true);
    const state = { itemId: session.libraryItemId, session, playing: true, position: 0, finished: false, error: null };
    const report = (started: boolean) => window.updateAndroidPlayback?.({ ...state, started });

    act(() => report(false));
    act(() => window.updateAndroidPlayback?.({
      ...state, session: { ...session, sessionId: 'previous-session' }, started: true,
    }));
    expect(onAudioStarted).not.toHaveBeenCalled();
    act(() => report(true));
    act(() => report(true));
    expect(onAudioStarted).toHaveBeenCalledOnce();
  });

  it.each([
    { error: 'Could not play this audio track.', autoplayBlocked: false },
    { error: null, autoplayBlocked: true },
  ])('preserves the ready notice when native startup fails or is canceled ($autoplayBlocked)', (outcome) => {
    const onAudioStarted = vi.fn();
    const onAutoplayBlocked = vi.fn();
    render(
      <AudioPlayer session={session} autoPlay canAutoplay={() => true}
        onClose={vi.fn()} onAudioStarted={onAudioStarted} onAutoplayBlocked={onAutoplayBlocked} />
    );
    act(() => window.updateAndroidPlayback?.({
      itemId: session.libraryItemId, session, playing: false, position: 0, finished: false,
      ...outcome,
    }));
    expect(onAudioStarted).not.toHaveBeenCalled();
    expect(onAutoplayBlocked).toHaveBeenCalledOnce();
  });
});
