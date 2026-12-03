import { useEffect, useState } from 'react';

export type WakeLockStatus = 'idle' | 'active' | 'unsupported' | 'unavailable';

interface WakeLockNavigator {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinel>;
  };
}

function isDocumentHidden() {
  return document.visibilityState === 'hidden';
}

export function useScreenWakeLock(active: boolean): WakeLockStatus {
  const [status, setStatus] = useState<WakeLockStatus>('idle');

  useEffect(() => {
    if (!active) {
      setStatus('idle');
      return;
    }

    const wakeLock = (navigator as WakeLockNavigator).wakeLock;
    if (!wakeLock || typeof wakeLock.request !== 'function') {
      setStatus('unsupported');
      return;
    }

    let cancelled = false;
    let sentinel: WakeLockSentinel | null = null;
    let requesting = false;

    function clearSentinel() {
      const current = sentinel;
      sentinel = null;
      if (current) {
        current.removeEventListener('release', onSentinelRelease);
      }
      return current;
    }

    function onSentinelRelease() {
      clearSentinel();
      if (!cancelled) {
        setStatus('idle');
      }
    }

    function releaseCurrent() {
      const current = clearSentinel();
      if (current && !current.released) {
        void current.release().catch(() => {});
      }
      if (!cancelled) {
        setStatus('idle');
      }
    }

    async function acquire() {
      if (cancelled || sentinel || requesting || isDocumentHidden()) return;
      requesting = true;
      try {
        const lock = await wakeLock!.request('screen');
        requesting = false;
        if (cancelled || isDocumentHidden()) {
          if (!lock.released) {
            void lock.release().catch(() => {});
          }
          return;
        }
        sentinel = lock;
        lock.addEventListener('release', onSentinelRelease);
        setStatus('active');
      } catch {
        requesting = false;
        if (!cancelled) {
          setStatus('unavailable');
        }
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === 'visible') {
        void acquire();
      } else {
        releaseCurrent();
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    void acquire();

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      releaseCurrent();
    };
  }, [active]);

  return status;
}
