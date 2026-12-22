export interface PassageAnchor { time: number; word: number; segment?: number }
type Axis = 'word' | 'time';

// Segment IDs partition an absolute recording timeline. Text may appear in a
// different order across segments but must increase inside each one.
export function passageRange(points: PassageAnchor[], value: number, from: Axis): PassageAnchor[] | undefined {
  if (!Number.isFinite(value) || !points.length) return;
  const segmented = points[0].segment !== undefined;
  const ranges: PassageAnchor[][] = [];
  const seen = new Set<number>();
  let previous: PassageAnchor | undefined;
  for (const point of points) {
    if (!Number.isFinite(point.time) || point.time < 0 || !Number.isSafeInteger(point.word) || point.word < 0 ||
        (previous && point.time <= previous.time) || (point.segment !== undefined) !== segmented) return;
    if (!previous || point.segment !== previous.segment) {
      if (point.segment !== undefined) {
        if (!Number.isSafeInteger(point.segment) || point.segment < 1 || seen.has(point.segment)) return;
        seen.add(point.segment);
      }
      ranges.push([]);
    } else if (point.word <= previous.word) return;
    ranges.at(-1)!.push(point);
    previous = point;
  }
  const range = ranges.find(r => r[0][from] <= value && value <= r.at(-1)![from]);
  if (!range || range.length < (segmented ? 3 : 2)) return;
  if (ranges.some(r => r !== range && r[0].word <= range.at(-1)!.word && range[0].word <= r.at(-1)!.word)) return;
  return range;
}

export function projectPassage(points: PassageAnchor[], value: number, from: Axis): number | null {
  const range = passageRange(points, value, from);
  if (!range) return null;
  const to = from === 'time' ? 'word' : 'time';
  const upper = range.findIndex((point) => point[from] > value);
  if (upper < 0) return range.at(-1)![to];
  const a = range[upper - 1], b = range[upper];
  return a[to] + (value - a[from]) / (b[from] - a[from]) * (b[to] - a[to]);
}

export const PDF_SCALE = 100_000_000;
