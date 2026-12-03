export const DEFAULT_EDGE_MARGIN_PX = 16;
export const DEFAULT_SWIPE_THRESHOLD_PX = 48;
export const DEFAULT_TAP_MAX_DISTANCE_PX = 12;

export interface GestureInput {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  bounds: { left: number; right: number };
  edgeMarginPx?: number;
  swipeThresholdPx?: number;
  tapMaxDistancePx?: number;
}

export type RecognizedGesture =
  | { type: 'tap' }
  | { type: 'swipe-left' }
  | { type: 'swipe-right' }
  | { type: 'swipe-vertical'; direction: 'up' | 'down' }
  | { type: 'ignored'; reason: 'edge' | 'threshold' };

export function isInEdgeExclusionZone(
  x: number,
  bounds: { left: number; right: number },
  edgeMarginPx = DEFAULT_EDGE_MARGIN_PX
): boolean {
  if (bounds.right - bounds.left <= edgeMarginPx * 2) return false;
  return x - bounds.left < edgeMarginPx || bounds.right - x < edgeMarginPx;
}

export function classifyGesture({
  startX,
  startY,
  endX,
  endY,
  bounds,
  edgeMarginPx = DEFAULT_EDGE_MARGIN_PX,
  swipeThresholdPx = DEFAULT_SWIPE_THRESHOLD_PX,
  tapMaxDistancePx = DEFAULT_TAP_MAX_DISTANCE_PX,
}: GestureInput): RecognizedGesture {
  if (isInEdgeExclusionZone(startX, bounds, edgeMarginPx)) {
    return { type: 'ignored', reason: 'edge' };
  }
  const dx = endX - startX;
  const dy = endY - startY;
  const distance = Math.hypot(dx, dy);
  if (distance <= tapMaxDistancePx) {
    return { type: 'tap' };
  }
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX >= swipeThresholdPx && absX > absY) {
    return { type: dx < 0 ? 'swipe-left' : 'swipe-right' };
  }
  if (absY >= swipeThresholdPx && absY > absX) {
    return { type: 'swipe-vertical', direction: dy < 0 ? 'up' : 'down' };
  }
  return { type: 'ignored', reason: 'threshold' };
}
