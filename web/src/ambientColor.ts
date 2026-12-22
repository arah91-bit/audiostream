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

function makeAccent(r: number, g: number, b: number): AmbientAccent {
  const cr = Math.max(0, Math.min(255, Math.round(r)));
  const cg = Math.max(0, Math.min(255, Math.round(g)));
  const cb = Math.max(0, Math.min(255, Math.round(b)));
  const rgb = `${cr}, ${cg}, ${cb}`;
  return {
    rgb,
    primary: `rgb(${rgb})`,
    soft: `rgba(${rgb}, 0.18)`,
    glow: `rgba(${rgb}, 0.28)`,
  };
}

export function getFallbackAmbientAccent(seed = ''): AmbientAccent {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const [r, g, b] = FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length];
  return makeAccent(r, g, b);
}

export function extractAmbientAccentFromPixels(
  pixels: Uint8ClampedArray,
  fallbackSeed = ''
): AmbientAccent {
  let weightedR = 0;
  let weightedG = 0;
  let weightedB = 0;
  let totalWeight = 0;

  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (a < 128) continue;

    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;

    // Ignore near-black and near-white pixels
    if (luma < 28 || luma > 235) continue;

    const chroma = max - min;
    // Ignore near-monochrome pixels unless nothing else exists
    if (chroma < 18) continue;

    const weight = 1 + chroma / 64;
    weightedR += r * weight;
    weightedG += g * weight;
    weightedB += b * weight;
    totalWeight += weight;
  }

  if (totalWeight === 0) {
    return getFallbackAmbientAccent(fallbackSeed);
  }

  return makeAccent(
    weightedR / totalWeight,
    weightedG / totalWeight,
    weightedB / totalWeight
  );
}

export function extractAmbientAccent(coverUrl: string): Promise<AmbientAccent> {
  if (!coverUrl || typeof Image === 'undefined') {
    return Promise.resolve(getFallbackAmbientAccent(coverUrl));
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    const finishFallback = () => resolve(getFallbackAmbientAccent(coverUrl));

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
        resolve(extractAmbientAccentFromPixels(data, coverUrl));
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
