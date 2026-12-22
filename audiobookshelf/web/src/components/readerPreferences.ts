export const palettes = {
  Day: ['#fffdf7', '#25221e', '#e7dfcd', '#775020'],
  Night: ['#191c23', '#e2e4e9', '#363b46', '#f3c786'],
  'Night Contrast': ['#050505', '#ffffff', '#777777', '#ffe082'],
  Sepia: ['#eee0c5', '#483726', '#c9b58e', '#754716'],
  'Sepia Contrast': ['#f7e7c4', '#211609', '#aa9064', '#653712'],
  Twilight: ['#29263c', '#ece4f4', '#57506f', '#dfc1ff'],
  Console: ['#101b14', '#b2f0bc', '#42664b', '#e0ffae'],
} as const;

export const fonts = {
  Palatino: '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif',
  Georgia: 'Georgia, serif',
  Sans: 'system-ui, sans-serif',
  Mono: '"Courier New", monospace',
} as const;

export const readerDefaults = {
  flow: 'scroll' as 'scroll' | 'flip',
  palette: 'Day' as keyof typeof palettes,
  font: 'Palatino' as keyof typeof fonts,
  size: 20,
  weight: 400,
  spacing: 1.6,
  margin: 24,
  align: 'start' as 'start' | 'left' | 'center' | 'right' | 'justify',
  scrollSpeed: 30,
  zoom: 100,
  wpm: 320,
};

export type ReaderPreferences = typeof readerDefaults;

export function loadReaderValue(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); }
  catch { return null; }
}

export function saveReaderValue(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Browser storage is unavailable. */ }
}

export function readReaderPreferences(key: string): ReaderPreferences {
  const value = loadReaderValue(key);
  if (!value || typeof value !== 'object') return { ...readerDefaults };
  const input = value as Record<string, unknown>;
  const number = (field: keyof ReaderPreferences, min: number, max: number) => {
    const saved = input[field];
    return typeof saved === 'number' && Number.isFinite(saved)
      ? Math.max(min, Math.min(max, saved)) : Number(readerDefaults[field]);
  };
  return {
    flow: input.flow === 'flip' ? 'flip' : 'scroll',
    palette: typeof input.palette === 'string' && Object.hasOwn(palettes, input.palette)
      ? input.palette as keyof typeof palettes : readerDefaults.palette,
    font: typeof input.font === 'string' && Object.hasOwn(fonts, input.font)
      ? input.font as keyof typeof fonts : readerDefaults.font,
    align: input.align === 'left' || input.align === 'center' || input.align === 'right' || input.align === 'justify'
      ? input.align : input.align === 'end' ? 'right' : 'start',
    size: number('size', 14, 42),
    weight: number('weight', 300, 800),
    spacing: number('spacing', 1.2, 2.4),
    margin: number('margin', 8, 64),
    scrollSpeed: number('scrollSpeed', 5, 120),
    zoom: number('zoom', 100, 200),
    wpm: number('wpm', 100, 900),
  };
}
