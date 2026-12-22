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

it('offers available volumes from the same recording in order and describes missing volumes', async () => {
  openBook();
  const volume = (number: number, parentId = 'series', libraryItemId = 'audio') => ({
    ...item,
    book: { ...item.book, id: 'child-' + number, title: 'Book ' + number, libraryItemId },
    volume: { number, total: 6, parentId, start: 100 * (number - 1), end: 100 * number },
  });
  const current = volume(4);
  const first = volume(1);
  const onSelect = vi.fn();
  render(<EbookReader item={current} listenerId="reader" onHome={vi.fn()} onSelectVolume={onSelect}
    volumes={[current, first, volume(2, 'unrelated'), volume(3, 'series', 'other-audio'),
      { ...volume(5), status: 'failed' }, volume(6)]} />);
  const select = screen.getByRole('combobox', { name: 'Volume' });
  expect(select).toHaveValue('4');
  expect(select).toHaveAccessibleDescription('3 of 6 available');
  const options = within(select).getAllByRole('option');
  expect(options.map(option => option.textContent)).toEqual([
    'Volume 1 · Book 1', 'Volumes 2–3 unavailable', 'Volume 4 · Book 4', 'Volume 5 unavailable', 'Volume 6 · Book 6',
  ]);
  expect(options[1]).toBeDisabled();
  expect(options[3]).toBeDisabled();
  await userEvent.selectOptions(select, '1');
  expect(onSelect).toHaveBeenCalledWith(first);
});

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
