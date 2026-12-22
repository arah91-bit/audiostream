// Retain recent catalog responses across visits on this device.
const prefix = 'audiostream:catalog:v1:';

export function readCatalogCache<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(prefix + key);
    return raw ? JSON.parse(raw) as T : undefined;
  } catch {
    return undefined;
  }
}

export function writeCatalogCache<T>(key: string, value: T) {
  try {
    const keys = Object.keys(localStorage).filter((entry) => entry.startsWith(prefix));
    if (keys.length >= 20 && !keys.includes(prefix + key)) {
      localStorage.removeItem(keys[0]);
    }
    localStorage.setItem(prefix + key, JSON.stringify(value));
  } catch {
    // Browsing also works when device storage is full or disabled.
  }
}
