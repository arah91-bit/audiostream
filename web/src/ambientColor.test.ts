import { describe, expect, it } from 'vitest';
import {
  extractAmbientAccentFromPixels,
  getFallbackAmbientAccent,
} from './ambientColor';

describe('ambientColor', () => {
  it('extracts a vibrant dominant accent from RGBA pixel data while ignoring near-black and near-white pixels', () => {
    // 4 pixels: near-black, near-white, and two vivid teal pixels
    const pixels = new Uint8ClampedArray([
      10, 10, 10, 255,
      250, 250, 250, 255,
      20, 180, 190, 255,
      30, 170, 180, 255,
    ]);

    const accent = extractAmbientAccentFromPixels(pixels);
    expect(accent.rgb).toBe('25, 175, 185');
    expect(accent.primary).toBe('rgb(25, 175, 185)');
    expect(accent.soft).toContain('rgba(25, 175, 185,');
    expect(accent.glow).toContain('rgba(25, 175, 185,');
  });

  it('returns a deterministic fallback accent when all pixels are monochrome or empty', () => {
    const empty = new Uint8ClampedArray([]);
    const accent = extractAmbientAccentFromPixels(empty, '/api/covers/item-1');
    const sameSeed = getFallbackAmbientAccent('/api/covers/item-1');

    expect(accent).toEqual(sameSeed);
    expect(accent.primary).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
  });
});
