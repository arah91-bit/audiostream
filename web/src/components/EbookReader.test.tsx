import { SyncedReader } from './SyncedReader';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EbookImport } from '@audiostream/shared';
import { expect, it, vi } from 'vitest';
import { EbookReader } from './EbookReader';

const item = {
  status: 'ready', book: { id: 'test-book', title: 'A Story' },
  asset: { format: 'epub', revision: 'test-revision', source: 'fixture' },
} as EbookImport;

function openBook() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    chapters: [
      { title: 'Opening', paragraphs: ['Once the gardeners heard a bird sing.', 'A later paragraph in the opening.'] },
      { title: 'At sea', paragraphs: ['A lantern marked the harbor entrance.'] },
    ],
  }));
}

it('makes both sides of a chapter boundary readable in one scroll and resumes old chapter saves', async () => {
  openBook();
  localStorage.setItem('["ebook-position","reader-a","test-book","test-revision"]', '1');
  const activity = vi.fn();
  render(<EbookReader item={item} listenerId="reader-a" onHome={vi.fn()} onPosition={activity} />);
  const book = within(await screen.findByLabelText('Book text'));
  expect(book.getByText(/later paragraph/)).toBeVisible();
  expect(book.getByText(/lantern marked/)).toBeVisible();
  expect(screen.getByLabelText('Book text')).toHaveAttribute('data-word-position', '13');
  expect(activity).not.toHaveBeenCalled();
});

it('requires an explicit exit after revealing controls and adjusting settings in fullscreen', async () => {
  openBook();
  const user = userEvent.setup();
  const onFullscreenChange = vi.fn();
  render(<EbookReader item={item} listenerId="reader-a" onHome={vi.fn()} onFullscreenChange={onFullscreenChange} />);
  const text = await screen.findByText(/gardeners/);
  await user.click(screen.getByRole('button', { name: 'Fullscreen' }));
  expect(onFullscreenChange).toHaveBeenLastCalledWith(true);
  expect(screen.queryByRole('button', { name: 'Exit fullscreen' })).toBeNull();
  await user.click(text);
  await user.click(screen.getByRole('button', { name: 'Reader settings' }));
  const settings = screen.getByRole('dialog', { name: 'Settings' });
  await user.click(within(settings).getByRole('radio', { name: 'Twilight' }));
  fireEvent.change(within(settings).getByRole('slider', { name: 'Font size' }), { target: { value: '24' } });
  await user.click(within(settings).getByRole('button', { name: 'Close reader panel' }));
  expect(onFullscreenChange).toHaveBeenLastCalledWith(true);
  await user.click(text);
  expect(screen.queryByRole('button', { name: 'Exit fullscreen' })).toBeNull();
  await user.keyboard('{Escape}');
  expect(onFullscreenChange).toHaveBeenLastCalledWith(true);
  await user.click(screen.getByRole('button', { name: 'Exit fullscreen' }));
  expect(onFullscreenChange).toHaveBeenLastCalledWith(false);
  expect(screen.getByRole('button', { name: 'Fullscreen' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Reader settings' }));
  expect(screen.getByRole('slider', { name: 'Font size' })).toHaveValue('24');
  expect(screen.getByRole('radio', { name: 'Twilight' })).toBeChecked();
});

it('keeps the semantic place across display modes and returns from a search or bookmark', async () => {
  openBook();
  const activity = vi.fn();
  const user = userEvent.setup();
  render(<EbookReader item={item} listenerId="reader-a" initialWord={3} onPosition={activity} onHome={vi.fn()} />);
  const place = () => screen.getByLabelText('Book text').getAttribute('data-word-position');
  await screen.findByText(/gardeners/);
  expect(place()).toBe('3');
  const button = (name: string) => user.click(screen.getByRole('button', { name }));

  await button('Reader settings');
  await user.selectOptions(screen.getByLabelText('Page layout'), 'flip');
  await user.click(screen.getByRole('radio', { name: 'Twilight' }));
  await user.click(screen.getByRole('button', { name: 'Close reader panel' }));
  expect(place()).toBe('3');
  expect(activity).not.toHaveBeenCalled();

  await button('Bookmarks');
  await user.click(screen.getByRole('button', { name: 'Bookmark this place' }));
  await user.click(screen.getByRole('button', { name: 'Close reader panel' }));
  await button('Find in book');
  await user.type(screen.getByRole('searchbox', { name: 'Search book text' }), 'harbor');
  await user.click(screen.getByRole('button', { name: /^Find$/ }));
  const results = screen.getByRole('dialog', { name: 'Find in book' });
  await user.click(within(results).getByRole('button', { name: /harbor entrance/i }));
  expect(place()).not.toBe('3');
  await user.click(screen.getByRole('button', { name: 'Return to previous place' }));
  expect(place()).toBe('3');

  await button('Speed Read');
  expect(within(screen.getByLabelText('Speed Read', { exact: true })).getByText('heard').parentElement)
    .toHaveAttribute('data-word-position', '3');
  await user.click(screen.getByRole('button', { name: 'Back to reading' }));
  expect(place()).toBe('3');

  await button('Fullscreen');
  expect(screen.queryByRole('button', { name: 'Home' })).not.toBeInTheDocument();
  await user.keyboard('{Escape}');
  await button('Exit fullscreen');
  expect(screen.getByRole('button', { name: 'Home' })).toBeVisible();
  expect(place()).toBe('3');
});

it('jumps to a chapter without covering its opening or leaving fullscreen', async () => {
  openBook();
  const user = userEvent.setup();
  const reader = render(<EbookReader item={item} listenerId="reader-a" onHome={vi.fn()} />);
  const text = await screen.findByText(/gardeners/);
  await user.click(screen.getByRole('button', { name: 'Fullscreen' }));
  await user.click(text);
  await user.click(screen.getByRole('button', { name: /, Contents$/ }));
  await user.click(screen.getByRole('button', { name: '2. At sea' }));
  expect(screen.queryByRole('button', { name: 'Exit fullscreen' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Fullscreen' })).toBeNull();
  await user.click(text);
  expect(screen.getByRole('button', { name: /, Contents$/ })).toHaveTextContent('At sea');
  reader.unmount();
  render(<EbookReader item={item} listenerId="reader-a" onHome={vi.fn()} />);
  expect(await screen.findByRole('button', { name: /, Contents$/ })).toHaveTextContent('At sea');
});

it('auto-scrolls at reading pace, pauses on a tap, and leaves the last lines clear at the end', async () => {
  openBook();
  render(<EbookReader item={item} listenerId="reader-a" onHome={vi.fn()} />);
  const text = await screen.findByText(/gardeners/);
  const view = screen.getByLabelText('Book text');
  Object.defineProperties(view, { clientHeight: { value: 500 }, scrollHeight: { value: 600 } });
  const clock = new Map<number, FrameRequestCallback>();
  let handle = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) => {
    clock.set(++handle, fn);
    return handle;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { clock.delete(id); });
  const frame = (time: number) => act(() => {
    const callbacks = Array.from(clock.values());
    clock.clear();
    callbacks.forEach((fn) => fn(time));
  });
  const start = () => fireEvent.click(screen.getByRole('button', { name: 'Auto-scroll' }));
  fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
  fireEvent.click(text);
  start();
  const now = performance.now();
  for (let i = 0; i < 61; i++) frame(now + i * 16);
  expect(view.scrollTop).toBeGreaterThan(25);
  expect(view.scrollTop).toBeLessThan(35);
  fireEvent.click(text);
  const paused = view.scrollTop;
  frame(now + 1200);
  expect(view.scrollTop).toBe(paused);
  expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeVisible();
  start();
  view.scrollTop = 100;
  frame(now + 1400);
  expect(screen.queryByRole('button', { name: 'Exit fullscreen' })).toBeNull();
  fireEvent.click(text);
  expect(screen.getByRole('button', { name: 'Auto-scroll' })).toHaveAttribute('aria-pressed', 'false');
});

it.each([
  { name: 'newer audio', audioAt: 21, expected: '16' },
  { name: 'mirrored audio', audioAt: 20, expected: '3' },
])('opens the correct passage for $name without reporting movement', async ({ audioAt, expected }) => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    String(url).includes('/progress?') ? Response.json({
      reading: { changedAt: 20, offset: 3, total: 20 },
      audio: { offset: 700, total: 1000, changedAt: audioAt, lastUpdate: 90, itemId: 'audio',
        chapter: { title: 'At sea', start: 600, end: 800 } },
    }) : Response.json({ chapters: [
      { title: 'Opening', paragraphs: ['Once the gardeners heard a bird sing.', 'A later paragraph in the opening.'] },
      { title: 'At sea', paragraphs: ['A lantern marked the harbor entrance.'] },
    ] }));
  const pending = vi.fn();
  render(<SyncedReader item={item} listenerId={'reader-' + audioAt} pending={pending} onHome={vi.fn()} />);
  await screen.findByText(/gardeners/);
  expect(screen.getByLabelText('Book text')).toHaveAttribute('data-word-position', expected);
  expect(pending).not.toHaveBeenCalled();
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
});

it('follows aligned passages in the shared player without publishing programmatic reading changes', async () => {
  openBook();
  const user = userEvent.setup();
  const onMove = vi.fn();
  const play = vi.fn(async () => true);
  const pause = vi.fn();
  const alignment = {
    revision: 'test-revision', audioRevision: 'recording', itemId: 'audio', duration: 60, words: 19,
    cues: [
      { word: 2, endWord: 4, start: 1, end: 2 },
      { word: 13, endWord: 15, start: 2, end: 4 },
    ],
  };
  const view = (seconds: number) => <EbookReader item={item} listenerId="following" onHome={vi.fn()}
    initialAudio={{ offset: 1.25, total: 60, changedAt: 10 }} alignment={alignment} onMove={onMove}
    readAlong={{ itemId:'audio', audioRevision:'recording', playing:true, seconds, play, pause }} />;
  const root = render(view(1.25));
  await user.click(await screen.findByRole('button', { name:'Read along' }));
  expect(play).toHaveBeenCalledWith('audio','recording',1.25,expect.any(AbortSignal));
  expect(root.container.querySelector('mark')).toHaveTextContent('gardeners heard');
  root.rerender(view(2));
  expect(screen.getByLabelText('Book text')).toHaveAttribute('data-word-position', '13');
  expect(root.container.querySelector('mark')).toHaveTextContent('A lantern');
  await user.click(screen.getByRole('button', { name:'Stop following' }));
  expect(pause).toHaveBeenCalledOnce();
  expect(root.container.querySelector('mark')).toBeNull();
  expect(onMove).not.toHaveBeenCalled();
});

it('opens directly in Read along and seeks only when a listener explicitly chooses selected text', async () => {
  openBook();
  const move = vi.fn();
  const play = vi.fn(async () => true);
  const alignment = {
    revision: 'test-revision', audioRevision: 'recording', itemId: 'audio', duration: 60, words: 19,
    cues: [
      { word: 0, endWord: 2, start: 0, end: 1 },
      { word: 2, endWord: 4, start: 1, end: 2 },
    ],
  };
  const view = render(<EbookReader followOnOpen item={item} listenerId="follow" onHome={vi.fn()}
    alignment={alignment} onMove={move} initialAudio={{ offset: 1.25, total: 60, changedAt: 10 }}
    readAlong={{ itemId: 'audio', audioRevision: 'recording', seconds: 1.25, playing: true, play, pause: vi.fn() }} />);
  await screen.findByText(/gardeners heard/);
  expect(view.container.querySelector('mark')).toHaveTextContent('gardeners heard');
  const range = document.createRange();
  const start = view.container.querySelector('[data-start="0"]')!.firstChild!;
  range.setStart(start, 0);
  range.setEnd(start, 4);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent(document, new Event('selectionchange'));
  const button = await screen.findByRole('button', { name: 'Play from here' });
  expect(play).not.toHaveBeenCalled();
  expect(move).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(play).toHaveBeenCalledWith('audio', 'recording', 0, expect.any(AbortSignal));
});
