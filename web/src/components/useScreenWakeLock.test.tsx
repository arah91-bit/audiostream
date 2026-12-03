import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useScreenWakeLock } from './useScreenWakeLock';

function WakeLockHarness({ active }: { active: boolean }) {
  const status = useScreenWakeLock(active);
  return <div data-testid="wake-status">{status}</div>;
}

function createFakeSentinel() {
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
}

describe('useScreenWakeLock', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'wakeLock');
  });

  it('acquires wake lock when active and releases cleanly on deactivate', async () => {
    const sentinel = createFakeSentinel();
    const request = vi.fn().mockResolvedValue(sentinel);
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });

    const view = render(<WakeLockHarness active />);
    await act(async () => {});

    expect(request).toHaveBeenCalledWith('screen');
    expect(screen.getByTestId('wake-status')).toHaveTextContent('active');

    view.rerender(<WakeLockHarness active={false} />);
    expect(sentinel.release).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('wake-status')).toHaveTextContent('idle');
  });

  it('releases on tab hide and re-acquires on visibility return', async () => {
    const first = createFakeSentinel();
    const second = createFakeSentinel();
    const request = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });
    let visibility: DocumentVisibilityState = 'visible';
    const visSpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);

    const view = render(<WakeLockHarness active />);
    await act(async () => {});
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('wake-status')).toHaveTextContent('active');

    visibility = 'hidden';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('wake-status')).toHaveTextContent('idle');

    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('wake-status')).toHaveTextContent('active');

    view.unmount();
    expect(second.release).toHaveBeenCalledTimes(1);
    visSpy.mockRestore();
  });

  it('releases sentinel if in-flight request resolves after unmount', async () => {
    const sentinel = createFakeSentinel();
    let resolveLock!: (lock: typeof sentinel) => void;
    const request = vi.fn(
      () =>
        new Promise<typeof sentinel>((resolve) => {
          resolveLock = resolve;
        })
    );
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });

    const view = render(<WakeLockHarness active />);
    view.unmount();
    await act(async () => {
      resolveLock(sentinel);
    });

    expect(sentinel.release).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully when Wake Lock API is unsupported or rejected', async () => {
    const view = render(<WakeLockHarness active />);
    expect(screen.getByTestId('wake-status')).toHaveTextContent('unsupported');
    view.unmount();

    const request = vi.fn().mockRejectedValue(new DOMException('Not allowed', 'NotAllowedError'));
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request },
    });
    render(<WakeLockHarness active />);
    await act(async () => {});
    expect(screen.getByTestId('wake-status')).toHaveTextContent('unavailable');
  });
});
