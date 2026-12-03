import { describe, expect, it } from 'vitest';
import { classifyGesture } from './gestureRecognizer';

const BOUNDS = { left: 0, right: 390 };

describe('classifyGesture', () => {
  it('recognizes a tap inside safe bounds', () => {
    expect(
      classifyGesture({
        startX: 195,
        startY: 300,
        endX: 199,
        endY: 304,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'tap' });
  });

  it('recognizes horizontal left and right swipes', () => {
    expect(
      classifyGesture({
        startX: 250,
        startY: 300,
        endX: 150,
        endY: 312,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'swipe-left' });

    expect(
      classifyGesture({
        startX: 150,
        startY: 300,
        endX: 260,
        endY: 285,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'swipe-right' });
  });

  it('recognizes vertical up and down swipes', () => {
    expect(
      classifyGesture({
        startX: 195,
        startY: 350,
        endX: 204,
        endY: 220,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'swipe-vertical', direction: 'up' });

    expect(
      classifyGesture({
        startX: 195,
        startY: 220,
        endX: 188,
        endY: 350,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'swipe-vertical', direction: 'down' });
  });

  it('ignores drags and taps starting inside left or right edge exclusion zones', () => {
    expect(
      classifyGesture({
        startX: 10,
        startY: 300,
        endX: 160,
        endY: 300,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'ignored', reason: 'edge' });

    expect(
      classifyGesture({
        startX: 380,
        startY: 300,
        endX: 220,
        endY: 300,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'ignored', reason: 'edge' });

    expect(
      classifyGesture({
        startX: 4,
        startY: 300,
        endX: 4,
        endY: 300,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'ignored', reason: 'edge' });
  });

  it('ignores short drags that exceed tap radius without reaching swipe threshold', () => {
    expect(
      classifyGesture({
        startX: 195,
        startY: 300,
        endX: 220,
        endY: 300,
        bounds: BOUNDS,
      })
    ).toEqual({ type: 'ignored', reason: 'threshold' });
  });
});
