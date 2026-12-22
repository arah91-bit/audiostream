import { describe, expect, it } from 'vitest';
import {
  extractAmbientAccentFromPixels,
  getFallbackAmbientAccent,
} from './ambientColor';

function contrast(first: number[], second: number[]) {
  const luminance = (channels: number[]) =>
    channels.reduce((value, channel, index) => {
      const srgb = channel / 255;
      const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      return value + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
  const values = [luminance(first), luminance(second)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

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
    const [red, green, blue] = accent.rgb.split(', ').map(Number);
    expect(green - red).toBeGreaterThan(100);
    expect(blue).toBeGreaterThan(green);
    expect(accent.primary).toBe(`rgb(${accent.rgb})`);
    expect(accent.soft).toContain(`rgba(${accent.rgb},`);
    expect(accent.glow).toContain(`rgba(${accent.rgb},`);
  });

  it('selects a prominent warm cluster when a cover contains opposing hues', () => {
    const pixels = new Uint8ClampedArray([
      190, 85, 35, 255,
      200, 110, 42, 255,
      180, 73, 38, 255,
      35, 140, 190, 255,
      42, 132, 200, 255,
    ]);

    const [red, green, blue] = extractAmbientAccentFromPixels(pixels).rgb.split(', ').map(Number);
    expect(red - green).toBeGreaterThan(40);
    expect(green - blue).toBeGreaterThan(20);
  });

  it.each([
    { name: 'brown', channels: [133, 78, 40] },
    { name: 'tan', channels: [217, 183, 140] },
    { name: 'near-black warm', channels: [7, 4, 1] },
    { name: 'near-white warm', channels: [255, 253, 250] },
  ])('keeps $name accents warm and readable in both themes', ({ channels }) => {
    const pixels = new Uint8ClampedArray([...channels, 255]);

    for (const theme of ['dark', 'light'] as const) {
      const accent = extractAmbientAccentFromPixels(pixels, 'cover', theme);
      const rgb = accent.rgb.split(', ').map(Number);
      const [red, green, blue] = rgb;
      expect(red).toBeGreaterThan(green);
      expect(green).toBeGreaterThan(blue);

      const appBackground = theme === 'dark' ? [9, 11, 16] : [246, 247, 251];
      const surface = theme === 'dark' ? [18, 21, 31] : [255, 255, 255];
      const buttonText = theme === 'dark' ? [9, 11, 16] : [255, 255, 255];
      const secondaryText = theme === 'dark' ? [161, 161, 170] : [71, 85, 105];
      const composite = (background: number[], overlay: string) => {
        const [r, g, b, alpha] = overlay.slice(5, -1).split(', ').map(Number);
        return [r, g, b].map((channel, index) => channel * alpha + background[index] * (1 - alpha));
      };

      expect(contrast(rgb, appBackground)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgb, buttonText)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgb, composite(surface, accent.soft))).toBeGreaterThanOrEqual(4.5);
      const backdrop = composite(appBackground, accent.glow);
      expect(contrast(rgb, composite(backdrop, accent.soft))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(secondaryText, backdrop)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('returns a deterministic fallback accent when all pixels are monochrome or empty', () => {
    const empty = new Uint8ClampedArray([]);
    const accent = extractAmbientAccentFromPixels(empty, '/api/covers/item-1');
    const sameSeed = getFallbackAmbientAccent('/api/covers/item-1');

    expect(accent).toEqual(sameSeed);
    expect(accent.primary).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
  });
});
