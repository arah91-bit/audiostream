import { useLayoutEffect, useRef, useState } from 'react';

export function useListenerLayout(view: string, reading: boolean, mini: boolean, expanded: boolean) {
  const [height, setHeight] = useState(0);
  const views = useRef(new Map<string, { y: number; focus?: string; rows: number[] }>());
  useLayoutEffect(() => {
    if (expanded) return;
    const bar = document.querySelector<HTMLElement>('[aria-label="Mini-player"]');
    const measure = () => setHeight(bar?.offsetHeight ?? 0);
    measure();
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [reading, mini, expanded]);

  useLayoutEffect(() => {
    const main = document.querySelector('main');
    if (!main) return;
    const previous = views.current.get(view);
    const rows = () => [...main.querySelectorAll<HTMLElement>('.overflow-x-auto')];
    const identify = (item: Element) => item.getAttribute('aria-label') || item.textContent?.trim();
    const state = { y: previous?.y ?? 0, focus: previous?.focus, rows: previous?.rows ?? [] };
    function remember() { state.y = window.scrollY; state.rows = rows().map(el => el.scrollLeft); }
    function focused(event: FocusEvent) {
      if (event.target instanceof Element) state.focus = identify(event.target);
    }
    if (window.scrollY !== state.y) window.scrollTo(0, state.y);
    rows().forEach((el, i) => { el.scrollLeft = state.rows[i] ?? 0; });
    if (previous?.focus) {
      const target = [...main.querySelectorAll<HTMLElement>('button, input, select, a')].find(el => identify(el) === previous.focus);
      target?.focus({ preventScroll: true });
    }
    window.addEventListener('scroll', remember, true);
    main.addEventListener('focusin', focused);
    return () => {
      window.removeEventListener('scroll', remember, true);
      main.removeEventListener('focusin', focused);
      views.current.set(view, state);
    };
  }, [view]);
  return (reading ? 12 : 88) + (mini ? height || 68 : 0);
}
