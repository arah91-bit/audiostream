import type { EbookImport, PassageAlignment } from '@audiostream/shared';
import { api } from '../api';
import { fetchForListener, iosListener } from '../androidListener';
import { getLastKnownUser } from './offlineStore';
import { offlineStorage } from './storageContract';

function readerPath(itemId: string, ebook: EbookImport) {
  return '/offline/ebook?item=' + encodeURIComponent(itemId) +
    '&revision=' + encodeURIComponent(ebook.asset!.revision);
}

function openCache(userId: string) {
  return caches.open(offlineStorage.AUDIO_CACHE_PREFIX + userId);
}

export async function saveEbook(userId: string, itemId: string, ebook: EbookImport, audioRevision?: string) {
  const { format, revision } = ebook.asset!;
  const id = ebook.book.id;
  if (iosListener) {
    const response = await fetchForListener('/android/download/ebook', {
      method: 'POST', body: JSON.stringify({ item: itemId, id, format, revision }),
    });
    if (!response.ok) throw new Error('Could not save ebook');
    return (await response.json() as { bytes: number }).bytes;
  }

  const cache = await openCache(userId);
  const key = readerPath(itemId, ebook);
  const query = '?id=' + encodeURIComponent(id) + '&revision=' + encodeURIComponent(revision);
  const load = async (part: string, type: string) => {
    const response = await fetch('/api/ebooks/' + part + query, { credentials: 'include', cache: 'no-store' });
    if (response.status !== 200 || response.headers.get('Content-Type')?.split(';')[0] !== type) {
      throw new Error('Invalid ebook response');
    }
    const data = await response.arrayBuffer();
    if (!data.byteLength || getLastKnownUser()?.id !== userId) throw new Error('Ebook unavailable');
    return data;
  };

  const pdf = format === 'pdf';
  const file = await load('file', pdf ? 'application/pdf' : 'application/epub+zip');
  if (pdf) {
    await cache.put(key, new Response(file));
    return file.byteLength;
  }
  // The built-in EPUB reader uses server-extracted chapters.
  const chapters = await load('chapters', 'application/json');
  if (!JSON.parse(new TextDecoder().decode(chapters)).chapters?.length) throw new Error('Empty ebook');
  await cache.put(key + '&original', new Response(file));
  try {
    await cache.put(key, new Response(chapters));
  } catch (error) {
    await cache.delete(key + '&original');
    throw error;
  }
  let extra = 0;
  if (audioRevision) {
    try {
      const { alignment } = await api.readingProgress(id, revision, userId);
      if (alignment?.audioRevision === audioRevision && alignment.itemId === itemId &&
          alignment.revision === revision && getLastKnownUser()?.id === userId) {
        const bytes = new TextEncoder().encode(JSON.stringify(alignment));
        await cache.put(key + '&alignment', new Response(bytes));
        extra = bytes.byteLength;
      }
    } catch { /* The ebook and audio remain usable without optional highlights. */ }
  }
  return file.byteLength + chapters.byteLength + extra;
}

export async function cachedAlignment(user: string, item: EbookImport, id: string, audioRevision: string) {
  if (iosListener || getLastKnownUser()?.id !== user) return;
  const response = await (await openCache(user)).match(readerPath(id,item) + '&alignment');
  const alignment: PassageAlignment | undefined = await response?.json();
  if (alignment?.revision === item.asset?.revision && alignment?.itemId === id &&
      alignment.audioRevision === audioRevision) return alignment;
}

export async function readEbook(userId: string, itemId: string, ebook: EbookImport) {
  if (getLastKnownUser()?.id !== userId) throw new Error('Listener changed');
  const key = readerPath(itemId, ebook);
  const response = iosListener ? await fetch(key) : await (await openCache(userId)).match(key);
  if (!response?.ok) throw new Error('Missing ebook download');
  return response;
}

export async function removeEbook(userId: string, itemId: string, ebook: EbookImport) {
  if (iosListener) return; // Native removal deletes the entire book folder.
  const key = readerPath(itemId, ebook);
  const cache = await openCache(userId);
  await Promise.all([cache.delete(key), cache.delete(key + '&original'), cache.delete(key + '&alignment')]);
}
