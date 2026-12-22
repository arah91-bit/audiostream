import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import './discovery.css';

interface ShelfStripProps {
  title: string;
  heading: ReactNode;
  categories?: boolean;
  children: ReactNode;
}

export function ShelfStrip({ title, heading, categories, children }: ShelfStripProps) {
  const track = useRef<HTMLDivElement>(null);
  const id = useId();
  const [showAll, setShowAll] = useState(false);
  const [edges, setEdges] = useState({ before: false, after: false });

  useEffect(() => {
    const row = track.current;
    if (!row) return;
    function measure() {
      if (!row) return;
      const before = row.scrollLeft > 1;
      const after = row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
      setEdges(prev => prev.before === before && prev.after === after ? prev : { before, after });
    }
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(row);
    if (row.firstElementChild) observer?.observe(row.firstElementChild);
    window.addEventListener('resize', measure);
    row.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      row.removeEventListener('scroll', measure);
    };
  }, []);

  function scroll(direction: number) {
    const row = track.current;
    if (!row) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    row.scrollBy({ left: direction * Math.round(row.clientWidth * 0.85), behavior: reduced ? 'instant' : 'smooth' });
  }

  return (
    <>
      <div className="shelf-heading">
        <div className="min-w-0">{heading}</div>
        {(edges.before || edges.after || showAll) && (
          <div className="flex gap-1 shrink-0">
            {!categories && <button type="button" className="shelf-expand" aria-controls={id} aria-expanded={showAll}
              aria-label={(showAll ? 'Collapse ' : 'See all ') + title} onClick={() => setShowAll(!showAll)}>{showAll ? 'Less' : 'See all'}</button>}
            {!showAll && <><button type="button" aria-label={`Scroll ${title} left`} aria-controls={id}
              aria-disabled={!edges.before} onClick={() => edges.before && scroll(-1)}>
              <ChevronLeft aria-hidden="true" size={20} />
            </button>
            <button type="button" aria-label={`Scroll ${title} right`} aria-controls={id}
              aria-disabled={!edges.after} onClick={() => edges.after && scroll(1)}>
              <ChevronRight aria-hidden="true" size={20} />
            </button></>}
          </div>
        )}
      </div>
      <div id={id} data-all={showAll} ref={track} className="overflow-x-auto no-scrollbar"
        role={categories ? 'group' : undefined} aria-label={categories ? 'Browse categories' : undefined}>
        <div className={`flex w-max p-1 ${categories ? 'gap-2' : 'gap-3.5'}`}>{children}</div>
      </div>
    </>
  );
}
