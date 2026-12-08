import { afterEach, expect, it, vi } from 'vitest';
import { bilingualTitle } from './open-library.js';

afterEach(() => vi.unstubAllGlobals());
it('requires exact authors, a complete title match, and an unambiguous paired title', async () => {
  const rows = [{ title: 'Otra vida / Another Life', author_name: ['Writer'] }];
  vi.stubGlobal('fetch', async () => Response.json({ docs: rows }));
  expect(await bilingualTitle('Otra vida', ['Writer'])).toBe('Another Life');
  expect(await bilingualTitle('Otra', ['Writer'])).toBeNull();
  expect(await bilingualTitle('Otra vida', ['Other writer'])).toBeNull();
  rows.push({ title: 'Otra vida / A Second Life', author_name: ['Writer'] });
  expect(await bilingualTitle('Otra vida', ['Writer'])).toBeNull();
});
