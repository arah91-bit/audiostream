import { hash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { AbsClient } from '../clients/abs.js';
import { openDatabase } from '../db/sqlite.js';
import { EbookImports } from './ebook-imports.js';

it('discards an ebook still loading when its recording is replaced', async () => {
  const edition: Edition = {
    primaryAsin: 'B012345678', asins: ['B012345678'], title: 'Test Book', narrators: [],
    isGraphicAudio: false, isUnabridged: true, isUsaRegion: true, releaseDate: null,
    minutes: 45, partCount: 1, coverUrl: null, libraryItemId: 'original',
  };
  const book: CatalogBook = {
    id: 'book', title: edition.title, subtitle: null, authors: ['One Writer'], series: [],
    summary: null, coverUrl: null, inLibrary: true, libraryItemId: 'original',
    defaultEdition: edition, editions: [edition],
  };
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const original = await pdf.save();
  pdf.addPage();
  const replacement = await pdf.save();
  const abs = new AbsClient('http://abs.test', 'library');
  const fetchBook = vi.spyOn(abs, 'fetchAttachedEbook')
    .mockResolvedValueOnce(new Response(new Uint8Array(original)))
    .mockResolvedValueOnce(new Response(new Uint8Array(replacement)));
  const db = openDatabase(':memory:');
  const imports = new EbookImports(db, abs, []);
  try {
    imports.start('listener', 'token', book, edition);
    expect(fetchBook).toHaveBeenCalledWith('token', 'original', book.title);
    imports.attached('listener', 'token', book.id, edition.primaryAsin, 'replacement');
    const latest = () => imports.list('listener', 'token')[0];
    await vi.waitFor(() => expect(latest().status).toBe('ready'));
    expect(latest().asset?.revision).toBe(hash('sha256', replacement));
    expect(fetchBook).toHaveBeenCalledTimes(2);
  } finally {
    await imports.close();
    db.close();
  }
});
