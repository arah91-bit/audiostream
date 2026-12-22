import type { Edition } from '@audiostream/shared';

export function upcomingRelease(edition: Edition, today = new Date()): string | null {
  const value = edition.releaseDate;
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const release = new Date(value + 'T00:00:00');
  const [year, month, day] = value.split('-').map(Number);
  if (release.getFullYear() !== year || release.getMonth() + 1 !== month ||
      release.getDate() !== day || release <= today) return null;
  return release.toLocaleDateString('en-US', { dateStyle: 'long' });
}
