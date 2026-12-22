import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export function useReaderControls(
  viewport: RefObject<HTMLDivElement | null>,
  speed: number,
  onFullscreenChange?: (fullscreen: boolean) => void,
) {
  const shell = useRef<HTMLElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [controls, showControls] = useState(true);
  const [scrolling, setScrolling] = useState(false);
  const [hint, setHint] = useState(false);

  const pause = useCallback(() => {
    setScrolling(false);
    showControls(true);
    setHint(false);
  }, []);

  const resumeReading = useCallback(() => {
    setScrolling(false);
    setHint(false);
    showControls(false);
  }, []);

  function enterFullscreen() {
    setFullscreen(true);
    showControls(false);
    setHint(true);
    // Fixed positioning also works in installed apps and browsers without this API.
    void shell.current?.requestFullscreen?.().catch(() => {});
  }

  const exitFullscreen = useCallback(() => {
    pause();
    restoreFocus.current = true;
    setFullscreen(false);
    if (document.fullscreenElement === shell.current) void document.exitFullscreen().catch(() => {});
  }, [pause]);

  useLayoutEffect(() => {
    if (!fullscreen) {
      if (restoreFocus.current) expand.current?.focus({ preventScroll: true });
      restoreFocus.current = false;
      return;
    }
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    onFullscreenChange?.(true);
    viewport.current?.focus({ preventScroll: true });
    function nativeExit() {
      if (!document.fullscreenElement) exitFullscreen();
    }
    document.addEventListener('fullscreenchange', nativeExit);
    return () => {
      document.removeEventListener('fullscreenchange', nativeExit);
      document.body.style.overflow = previous;
      onFullscreenChange?.(false);
    };
  }, [fullscreen, exitFullscreen, viewport, onFullscreenChange]);

  useEffect(() => {
    if (!hint) return;
    const timer = window.setTimeout(() => setHint(false), 3200);
    return () => window.clearTimeout(timer);
  }, [hint]);

  useEffect(() => {
    if (!scrolling || !viewport.current) return;
    const view = viewport.current;
    let last = performance.now(), remainder = 0;
    let frame: number;
    function tick(time: number) {
      if (view.scrollTop + view.clientHeight >= view.scrollHeight - 1) {
        setScrolling(false);
        return;
      }
      // Some browsers round scrollTop to whole pixels. Carry the fraction
      // forward so even slow speeds work on high-refresh displays.
      remainder += Math.max(0, Math.min(time - last, 100)) * speed / 1000;
      last = time;
      const step = Math.floor(remainder);
      if (step) {
        view.scrollTop += step;
        remainder -= step;
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    document.addEventListener('visibilitychange', pause);
    window.addEventListener('blur', pause);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', pause);
      window.removeEventListener('blur', pause);
    };
  }, [scrolling, speed, pause, viewport]);

  function toggleScroll() {
    if (scrolling) return pause();
    setHint(false);
    setScrolling(true);
    if (fullscreen) showControls(false);
    viewport.current?.focus({ preventScroll: true });
  }

  function toggleControls() {
    if (scrolling) return pause();
    setHint(false);
    if (fullscreen) showControls(!controls);
  }

  return { shell, expand, fullscreen, controls: !fullscreen || controls, scrolling, hint, pause, resumeReading, toggleScroll, toggleControls, enterFullscreen, exitFullscreen };
}
