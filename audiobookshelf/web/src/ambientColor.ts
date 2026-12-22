import type { ResolvedTheme } from './theme';

export interface AmbientAccent {
  rgb: string;
  primary: string;
  soft: string;
  glow: string;
}

const FALLBACK_PALETTE: [number, number, number][] = [
  [245, 158, 11], // amber
  [56, 189, 248], // sky
  [167, 139, 250], // violet
  [52, 211, 153], // emerald
  [251, 113, 133], // rose
  [96, 165, 250], // blue
];

type Rgb = [number, number, number];

const SOFT_OPACITY = 0.12;
const GLOW_OPACITY = 0.18;
const TINT_OPACITY = GLOW_OPACITY + SOFT_OPACITY * (1 - GLOW_OPACITY);

function hueOf(red: number, green: number, blue: number, max: number, chroma: number) {
  if (max === red) return ((green - blue) / chroma + 6) % 6;
  if (max === green) return 2 + (blue - red) / chroma;
  return 4 + (red - green) / chroma;
}

function hslToRgb(hue: number, saturation: number, lightness: number): Rgb {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const intermediate = chroma * (1 - Math.abs(hue % 2 - 1));
  const channels: Rgb[] = [
    [chroma, intermediate, 0],
    [intermediate, chroma, 0],
    [0, chroma, intermediate],
    [0, intermediate, chroma],
    [intermediate, 0, chroma],
    [chroma, 0, intermediate],
  ];
  const offset = lightness - chroma / 2;
  const [red, green, blue] = channels[Math.floor(hue)];
  return [
    Math.round((red + offset) * 255),
    Math.round((green + offset) * 255),
    Math.round((blue + offset) * 255),
  ];
}

function luminance(rgb: Rgb): number {
  const [red, green, blue] = rgb.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function hasTintContrast(rgb: Rgb, theme: ResolvedTheme): boolean {
  // Use the nearest-luminance surface from index.css and allow both tint layers to overlap.
  const surface: Rgb = theme === 'dark' ? [25, 29, 43] : [238, 240, 246];
  const mixed = (index: number) => rgb[index] * TINT_OPACITY + surface[index] * (1 - TINT_OPACITY);
  const tintedLuminance = luminance([mixed(0), mixed(1), mixed(2)]);
  const accentLuminance = luminance(rgb);
  const [lighter, darker] = theme === 'dark'
    ? [accentLuminance, tintedLuminance]
    : [tintedLuminance, accentLuminance];
  return (lighter + 0.05) / (darker + 0.05) >= 4.5;
}

function makeAccent(theme: ResolvedTheme, red: number, green: number, blue: number): AmbientAccent {
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const chroma = max - min;
  const hue = hueOf(red, green, blue, max, chroma);
  const sourceLightness = (max + min) / 510;
  const sourceSaturation = chroma / (255 * (1 - Math.abs(2 * sourceLightness - 1)));

  const dark = theme === 'dark';
  const saturation = Math.min(dark ? 0.82 : 0.75, Math.max(dark ? 0.35 : 0.4, sourceSaturation));
  let lightness = dark
    ? Math.max(0.56, Math.min(0.86, sourceLightness))
    : Math.max(0.2, Math.min(0.44, sourceLightness));
  let channels = hslToRgb(hue, saturation, lightness);
  while (!hasTintContrast(channels, theme)) {
    lightness += dark ? 0.01 : -0.01;
    channels = hslToRgb(hue, saturation, lightness);
  }

  const rgb = channels.join(', ');
  return {
    rgb,
    primary: `rgb(${rgb})`,
    soft: `rgba(${rgb}, ${SOFT_OPACITY})`,
    glow: `rgba(${rgb}, ${GLOW_OPACITY})`,
  };
}

export function getFallbackAmbientAccent(seed = '', theme: ResolvedTheme = 'dark'): AmbientAccent {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const [r, g, b] = FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length];
  return makeAccent(theme, r, g, b);
}

export function extractAmbientAccentFromPixels(
  pixels: Uint8ClampedArray,
  fallbackSeed = '',
  theme: ResolvedTheme = 'dark'
): AmbientAccent {
  const hueBinCount = 12;
  const bins = Array.from({ length: hueBinCount }, () => ({
    red: 0,
    green: 0,
    blue: 0,
    weight: 0,
  }));

  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const red = pixels[i];
    const green = pixels[i + 1];
    const blue = pixels[i + 2];
    const alpha = pixels[i + 3];
    if (alpha < 128) continue;

    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const chroma = max - min;
    if (chroma === 0) continue;

    const hue = hueOf(red, green, blue, max, chroma);
    const bin = bins[Math.floor(hue * 2)];
    // Favor colorful areas while retaining the hue of covers with only a subtle tint.
    const weight = (alpha / 255) * (chroma / (chroma + 32));
    bin.red += red * weight;
    bin.green += green * weight;
    bin.blue += blue * weight;
    bin.weight += weight;
  }

  // Score adjacent bins together so a single cluster can span a bin boundary or wrap around red.
  let strongest = 0;
  let strongestWeight = 0;
  for (let i = 0; i < hueBinCount; i += 1) {
    const weight = bins[i].weight + bins[(i + 1) % hueBinCount].weight;
    if (weight > strongestWeight) {
      strongest = i;
      strongestWeight = weight;
    }
  }
  if (strongestWeight === 0) return getFallbackAmbientAccent(fallbackSeed, theme);

  const first = bins[strongest];
  const second = bins[(strongest + 1) % hueBinCount];
  return makeAccent(
    theme,
    (first.red + second.red) / strongestWeight,
    (first.green + second.green) / strongestWeight,
    (first.blue + second.blue) / strongestWeight
  );
}

export function extractAmbientAccent(
  coverUrl: string,
  theme: ResolvedTheme = 'dark'
): Promise<AmbientAccent> {
  if (!coverUrl || typeof Image === 'undefined') {
    return Promise.resolve(getFallbackAmbientAccent(coverUrl, theme));
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    const finishFallback = () => resolve(getFallbackAmbientAccent(coverUrl, theme));

    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finishFallback();
          return;
        }
        ctx.drawImage(img, 0, 0, 24, 24);
        const { data } = ctx.getImageData(0, 0, 24, 24);
        resolve(extractAmbientAccentFromPixels(data, coverUrl, theme));
      } catch {
        finishFallback();
      }
    };

    img.onerror = finishFallback;
    img.src = coverUrl;
  });
}

export function applyAmbientAccent(accent: AmbientAccent | null): void {
  const root = document.documentElement;
  if (!accent) {
    root.style.removeProperty('--ambient-accent');
    root.style.removeProperty('--ambient-soft');
    root.style.removeProperty('--ambient-glow');
    return;
  }
  root.style.setProperty('--ambient-accent', accent.primary);
  root.style.setProperty('--ambient-soft', accent.soft);
  root.style.setProperty('--ambient-glow', accent.glow);
}
