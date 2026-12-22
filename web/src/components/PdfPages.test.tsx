import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import PdfPages from './PdfPages';

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 120,
      async getPage(page: number) {
        return {
          getViewport: ({ scale }: { scale: number }) => ({
            width: 400 * scale, height: (page === 49 ? 300 : 600) * scale,
          }),
          view: [0, 0, 400, 600],
          async getTextContent() {
            return { items: page !== 1 ? [] :
              ['Once upon a night', 'a small ship sailed', 'out across the bay.'].map((str, line) => ({
                str, dir: 'ltr', transform: [1, 0, 0, 1, 10, 100 - line * 20], height: 10, width: 100,
              })) };
          },
          render: () => ({ cancel() {}, promise: Promise.resolve() }),
          cleanup() {},
        };
      },
    }),
    destroy: async () => {},
  }),
}));

function makeReader() {
  const viewport = createRef<HTMLDivElement>();
  const controls = createRef<{ goTo: (page: number) => void }>();
  const onPage = vi.fn();
  const onMove = vi.fn();
  const onSpeedAvailability = vi.fn();
  const onExitSpeed = vi.fn();
  const attach = (el: HTMLDivElement | null) => {
    viewport.current = el;
    if (el) Object.defineProperties(el, {
      clientWidth: { value: 400 },
      clientHeight: { value: 500 },
    });
  };
  const reader = (zoom = 100, speedRead = false) => (
    <div ref={attach}>
      <PdfPages ref={controls} viewport={viewport} url="/book.pdf" resumeKey="pdf" zoom={zoom} onPage={onPage} onMove={onMove}
        speedRead={speedRead} running={false} wpm={320} onSpeedAvailability={onSpeedAvailability} onRunningChange={vi.fn()}
        onPace={vi.fn()} onExitSpeed={onExitSpeed} />
    </div>
  );
  return { viewport, controls, onPage, onMove, onSpeedAvailability, onExitSpeed, reader };
}

it('scrolls through adjacent PDF pages, preserves the selected page across zoom and resumes it on reopen', async () => {
  const { viewport, controls, onPage, reader } = makeReader();
  const { rerender, unmount } = render(reader());
  await screen.findByLabelText('Page 1 of 120');
  expect(screen.getByLabelText('Page 2 of 120')).toBeVisible();
  expect(screen.queryByLabelText('Page 50 of 120')).toBeNull();

  viewport.current!.scrollTop = 680;
  fireEvent.scroll(viewport.current!);
  expect(onPage).toHaveBeenLastCalledWith(2, 120);

  act(() => controls.current!.goTo(50));
  await waitFor(() => expect(onPage).toHaveBeenLastCalledWith(50, 120));
  expect(screen.queryByLabelText('Page 1 of 120')).toBeNull();
  expect(screen.getByLabelText('Page 50 of 120')).toBeVisible();
  const atPage50 = viewport.current!.scrollTop;
  rerender(reader(150));
  expect(viewport.current!.scrollTop).toBeGreaterThan(atPage50);
  expect(onPage).toHaveBeenLastCalledWith(50, 120);
  unmount();

  render(reader(100));
  await screen.findByLabelText('Page 50 of 120');
  expect(onPage).toHaveBeenLastCalledWith(50, 120);
});

it('offers Speed Read only on pages with ordered text and returns to that page', async () => {
  const { controls, onPage, onMove, onSpeedAvailability, onExitSpeed, reader } = makeReader();
  const { rerender } = render(reader());
  await waitFor(() => expect(onSpeedAvailability).toHaveBeenLastCalledWith(true));
  rerender(reader(100, true));
  expect(screen.getByText('Once')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Next words' }));
  expect(screen.getByText('night')).toBeVisible();
  expect(onMove).toHaveBeenCalledWith(expect.objectContaining({
    offset: 0, total: 120, pageWord: { index: 3, count: 12 },
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Back to reading' }));
  expect(onExitSpeed).toHaveBeenCalled();
  rerender(reader());
  expect(onPage).toHaveBeenLastCalledWith(1, 120);
  act(() => controls.current!.goTo(2));
  await waitFor(() => expect(onSpeedAvailability).toHaveBeenLastCalledWith(false));
});
