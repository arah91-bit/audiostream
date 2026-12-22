import { expect, it } from 'vitest';
import { matchesCatalogRuntime } from './staged-audio-publisher.js';

it('accepts small catalog discrepancies in either direction and caps the allowance for long books', () => {
  expect(matchesCatalogRuntime(69963.821678, 1165)).toBe(true);
  for (const [minutes, tolerance] of [[30, 60], [200, 120], [1165, 180]]) {
    for (const direction of [-1, 1]) {
      expect(matchesCatalogRuntime(minutes * 60 + direction * tolerance, minutes)).toBe(true);
      expect(matchesCatalogRuntime(minutes * 60 + direction * (tolerance + 1), minutes)).toBe(false);
    }
  }
});
