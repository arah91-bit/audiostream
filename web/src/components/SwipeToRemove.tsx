import { useRef, useState, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';

export function SwipeToRemove({
  children,
  className,
  onRemove,
}: {
  children: ReactNode;
  className: string;
  onRemove?: () => void;
}) {
  const gesture = useRef<{ id: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const [offset, setOffset] = useState(0);

  function reset() {
    gesture.current = null;
    setOffset(0);
  }

  return (
    <div
      className={onRemove ? 'relative isolate touch-pan-y touch-pinch-zoom overflow-hidden rounded-[inherit] select-none' : undefined}
      onPointerDown={(event) => {
        if (!onRemove || !event.isPrimary || event.button !== 0) return;
        suppressClick.current = false;
        gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onPointerMove={(event) => {
        const start = gesture.current;
        if (!start || start.id !== event.pointerId) return;
        const distance = start.x - event.clientX;
        if (!suppressClick.current) {
          const vertical = Math.abs(start.y - event.clientY);
          if ((vertical > 8 && vertical >= Math.abs(distance)) || distance < -8) {
            reset();
            return;
          }
          if (distance < 8 || distance <= vertical) return;
          suppressClick.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        setOffset(Math.max(0, distance));
      }}
      onPointerUp={(event) => {
        const start = gesture.current;
        if (!start || start.id !== event.pointerId) return;
        const threshold = Math.min(96, event.currentTarget.clientWidth * 0.35);
        const shouldRemove = suppressClick.current && start.x - event.clientX >= threshold;
        reset();
        if (shouldRemove) onRemove?.();
      }}
      onPointerLeave={() => {
        if (!suppressClick.current) reset();
      }}
      onPointerCancel={reset}
      onLostPointerCapture={(event) => {
        if (event.target === event.currentTarget) reset();
      }}
      onDragStart={(event) => {
        if (onRemove) event.preventDefault();
      }}
      onClickCapture={(event) => {
        if (suppressClick.current && event.detail > 0) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {offset > 0 && (
        <div
          aria-hidden="true"
          className="absolute inset-y-0 right-0 flex items-center justify-center gap-1.5 overflow-hidden whitespace-nowrap rounded-xl bg-[var(--danger-fill)] text-xs font-semibold text-white"
          style={{ width: offset, maxWidth: '100%' }}
        >
          <Trash2 className="size-4 shrink-0" />
          {offset >= 72 && 'Remove'}
        </div>
      )}
      <div className={className} style={offset > 0 ? { transform: `translateX(-${offset}px)` } : undefined}>
        {children}
      </div>
    </div>
  );
}
