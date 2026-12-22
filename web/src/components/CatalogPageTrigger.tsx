import { useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';

export function CatalogPageTrigger({ pageOffset, loadingMore = false, onLoadMore }: {
  pageOffset: number;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}) {
  const lastRequestedOffset = useRef<number | undefined>(undefined);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (loadingMore || !onLoadMore) return;
    const el = sentinelRef.current;
    if (!el) return;

    const viewport = window.visualViewport;
    const check = () => {
      const { top, bottom } = el.getBoundingClientRect();
      const visibleTop = viewport?.offsetTop ?? 0;
      const visibleBottom = visibleTop + (viewport?.height ?? window.innerHeight);
      if (top > visibleBottom + 200 || bottom < visibleTop) {
        lastRequestedOffset.current = undefined;
      } else if (lastRequestedOffset.current !== pageOffset) {
        lastRequestedOffset.current = pageOffset;
        onLoadMore();
      }
    };
    const observer = typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver(check, { rootMargin: '200px 0px' });
    observer?.observe(el);
    window.addEventListener('scroll', check, { capture: true, passive: true });
    window.addEventListener('resize', check);
    viewport?.addEventListener('resize', check);
    viewport?.addEventListener('scroll', check);
    const initialCheck = window.requestAnimationFrame(check);

    return () => {
      observer?.disconnect();
      window.cancelAnimationFrame(initialCheck);
      window.removeEventListener('scroll', check, true);
      window.removeEventListener('resize', check);
      viewport?.removeEventListener('resize', check);
      viewport?.removeEventListener('scroll', check);
    };
  }, [loadingMore, onLoadMore, pageOffset]);

  return (
    <div ref={sentinelRef} className="py-6 flex justify-center">
      {loadingMore ? (
        <Loader2
          className="w-5 h-5 animate-spin text-[var(--accent)]"
          aria-label="Loading more"
        />
      ) : (
        <button
          type="button"
          onClick={onLoadMore}
          className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-4 py-2 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          Load more
        </button>
      )}
    </div>
  );
}
