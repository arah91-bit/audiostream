import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../api';
import { editMark, readMarks, syncMarks } from './audioBookmarks';

const mark = { libraryItemId: 'edition-1', time: 930, title: 'The letter', createdAt: 1 };

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it('keeps unsent changes specific to a listener, recording and second', async () => {
  editMark('ada', mark);
  editMark('ada', { ...mark, title: 'Edited title' });
  editMark('ada', { ...mark, libraryItemId: 'edition-2' });
  editMark('ben', { ...mark, title: 'Private' });
  vi.spyOn(api, 'listBookmarks').mockRejectedValue(new TypeError('offline'));
  await expect(syncMarks('ada')).rejects.toThrow('offline');
  expect(readMarks('ada').edits).toHaveLength(2);
  expect(readMarks('ada').marks.map(item => item.title)).toEqual(['Edited title', 'The letter']);
  expect(readMarks('ben').marks.map(item => item.title)).toEqual(['Private']);
  editMark('ada', mark, true);
  expect(readMarks('ada').marks.map(item => item.libraryItemId)).toEqual(['edition-2']);
});

it('reconciles a lost successful response exactly once even with repeated reconnects', async () => {
  editMark('ada', mark);
  const list = vi.spyOn(api, 'listBookmarks').mockResolvedValueOnce({ bookmarks: [] }).mockResolvedValue({ bookmarks: [mark] });
  const create = vi.spyOn(api, 'createBookmark').mockRejectedValueOnce(new TypeError('connection dropped'));
  await expect(syncMarks('ada')).rejects.toThrow('connection dropped');
  expect(readMarks('ada').edits).toHaveLength(1);
  await Promise.all([syncMarks('ada'), syncMarks('ada'), syncMarks('ada', mark.libraryItemId)]);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(mark.libraryItemId, mark.title, mark.time, 'ada');
  expect(list).toHaveBeenCalledWith(mark.libraryItemId, 'ada');
  expect(readMarks('ada')).toEqual({ marks: [mark], edits: [] });
});

it('keeps a newer undo made while the bookmark was being uploaded', async () => {
  editMark('ada', mark);
  vi.spyOn(api, 'listBookmarks').mockResolvedValueOnce({ bookmarks: [] }).mockResolvedValue({ bookmarks: [mark] });
  vi.spyOn(api, 'createBookmark').mockImplementationOnce(async () => {
    editMark('ada', mark, true);
    return { bookmark: mark };
  });
  const remove = vi.spyOn(api, 'deleteBookmark').mockResolvedValue({ ok: true });
  await syncMarks('ada');
  expect(readMarks('ada').marks).toEqual([]);
  expect(readMarks('ada').edits).toHaveLength(1);
  await syncMarks('ada');
  expect(remove).toHaveBeenCalledWith(mark.libraryItemId, mark.time, 'ada');
  expect(readMarks('ada')).toEqual({ marks: [], edits: [] });
});
