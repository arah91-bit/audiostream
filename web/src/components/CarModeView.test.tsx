import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AudioBookmark } from '@audiostream/shared';
import { CarModeView, type CarModeViewProps } from './CarModeView';

const hadPointerEvent = typeof globalThis.PointerEvent !== 'undefined';

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}

beforeAll(() => {
  if (!hadPointerEvent) {
    Object.defineProperty(globalThis, 'PointerEvent', {
      configurable: true,
      value: TestPointerEvent,
    });
  }
});

afterAll(() => {
  if (!hadPointerEvent) {
    Reflect.deleteProperty(globalThis, 'PointerEvent');
  }
});

function makeProps(overrides?: Partial<CarModeViewProps>): CarModeViewProps {
  return {
    title: 'Mistborn: The Final Empire',
    chapterTitle: 'Chapter 1: Ash',
    playing: false,
    globalTime: 1300,
    duration: 3600,
    skipBackSeconds: 15,
    skipForwardSeconds: 30,
    speed: 1.25,
    sleepLabel: '15m',
    sleepActive: true,
    hasChapters: true,
    canNextChapter: true,
    onTogglePlay: vi.fn(),
    onSkipBack: vi.fn(),
    onSkipForward: vi.fn(),
    onPreviousChapter: vi.fn(),
    onNextChapter: vi.fn(),
    onCycleSpeed: vi.fn(),
    onQuickBookmark: vi.fn(async (): Promise<AudioBookmark> => ({
      libraryItemId: 'item-1',
      title: 'Bookmark at 21:40',
      time: 1300,
      createdAt: 100,
    })),
    onExit: vi.fn(),
    ...overrides,
  };
}

describe('CarModeView', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'wakeLock');
  });

  it('renders oversized Car Mode controls, status readouts, and triggers actions including Quick Bookmark', async () => {
    const props = makeProps();
    render(<CarModeView {...props} />);

    expect(screen.getByRole('dialog', { name: 'Car Mode' })).toBeInTheDocument();
    expect(screen.getByText('Mistborn: The Final Empire')).toBeInTheDocument();
    expect(screen.getByText('Chapter 1: Ash')).toBeInTheDocument();
    expect(screen.getByText(/1\.25x/)).toBeInTheDocument();
    expect(screen.getByText(/Sleep: 15m/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(props.onTogglePlay).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Back 15 seconds' }));
    expect(props.onSkipBack).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Forward 30 seconds' }));
    expect(props.onSkipForward).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Previous chapter' }));
    expect(props.onPreviousChapter).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    expect(props.onNextChapter).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Playback speed/i }));
    expect(props.onCycleSpeed).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Quick bookmark' }));
    });
    expect(props.onQuickBookmark).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent(/Bookmark saved at 21:40/i);

    fireEvent.click(screen.getByRole('button', { name: 'Exit Car Mode' }));
    expect(props.onExit).toHaveBeenCalledTimes(1);
  });

  it('supports Button-Free Gesture Mode for tap play/pause, edge-excluded horizontal swipes, and vertical swipe quick bookmark', async () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390);
    const props = makeProps({ playing: false });
    render(<CarModeView {...props} />);

    fireEvent.click(screen.getByRole('button', { name: 'Gestures' }));
    const surface = screen.getByTestId('gesture-surface');

    // Tap anywhere inside safe bounds -> play/pause
    fireEvent.pointerDown(surface, { pointerId: 1, clientX: 200, clientY: 320 });
    fireEvent.pointerUp(surface, { pointerId: 1, clientX: 202, clientY: 322 });
    expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Playing');

    // Swipe left -> skip back
    fireEvent.pointerDown(surface, { pointerId: 2, clientX: 280, clientY: 320 });
    fireEvent.pointerUp(surface, { pointerId: 2, clientX: 160, clientY: 325 });
    expect(props.onSkipBack).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('-15s');

    // Swipe right -> skip forward
    fireEvent.pointerDown(surface, { pointerId: 3, clientX: 120, clientY: 320 });
    fireEvent.pointerUp(surface, { pointerId: 3, clientX: 250, clientY: 315 });
    expect(props.onSkipForward).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('+30s');

    // Edge-drag from left edge (< 16px) and right edge (> 374px) must be ignored
    fireEvent.pointerDown(surface, { pointerId: 4, clientX: 10, clientY: 320 });
    fireEvent.pointerUp(surface, { pointerId: 4, clientX: 180, clientY: 320 });
    fireEvent.pointerDown(surface, { pointerId: 5, clientX: 382, clientY: 320 });
    fireEvent.pointerUp(surface, { pointerId: 5, clientX: 200, clientY: 320 });
    expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
    expect(props.onSkipBack).toHaveBeenCalledTimes(1);
    expect(props.onSkipForward).toHaveBeenCalledTimes(1);

    // Vertical swipe -> quick bookmark with transient visual feedback
    await act(async () => {
      fireEvent.touchStart(surface, { touches: [{ clientX: 200, clientY: 380 }] });
      fireEvent.touchEnd(surface, { changedTouches: [{ clientX: 205, clientY: 230 }] });
    });
    expect(props.onQuickBookmark).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent(/Bookmark saved at 21:40/i);
  });

  it('activates Screen Wake Lock across Car/Gesture modes, re-acquires on visibility return, and releases on exit', async () => {
    const createSentinel = () => {
      const target = new EventTarget();
      const sentinel = Object.assign(target, {
        released: false,
        type: 'screen' as const,
        onrelease: null,
        release: vi.fn(async () => {
          sentinel.released = true;
          sentinel.dispatchEvent(new Event('release'));
        }),
      });
      return sentinel;
    };
    const first = createSentinel();
    const second = createSentinel();
    const request = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });
    let visibility: DocumentVisibilityState = 'visible';
    const visSpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);

    const view = render(<CarModeView {...makeProps()} />);
    await act(async () => {});
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Screen wake lock active')).toBeInTheDocument();

    // Switching to Gesture Mode keeps wake lock without releasing
    fireEvent.click(screen.getByRole('button', { name: 'Gestures' }));
    expect(first.release).not.toHaveBeenCalled();

    // Tab hidden -> releases, tab visible -> re-acquires
    visibility = 'hidden';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(first.release).toHaveBeenCalledTimes(1);

    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(request).toHaveBeenCalledTimes(2);

    // Unmounting/exiting releases lock cleanly
    view.unmount();
    expect(second.release).toHaveBeenCalledTimes(1);
    visSpy.mockRestore();
  });

  it('disables unavailable chapter controls and shows failure feedback if quick bookmark fails', async () => {
    const props = makeProps({
      hasChapters: false,
      canNextChapter: false,
      onQuickBookmark: vi.fn().mockResolvedValue(null),
    });
    render(<CarModeView {...props} />);

    expect(screen.getByRole('button', { name: 'Previous chapter' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next chapter' })).toBeDisabled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Quick bookmark' }));
    });
    expect(screen.getByRole('status')).toHaveTextContent('Failed to save bookmark');
  });
});
