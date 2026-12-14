import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import PdfPages from './PdfPages';

const mocks = vi.hoisted(() => ({
  nativeListener: undefined as object | undefined,
  workerLoaded: false,
  destroy: vi.fn(async () => {}),
  native: vi.fn(),
  web: vi.fn(),
}));
vi.mock('../androidListener', () => mocks);
vi.mock('pdfjs-dist/legacy/build/pdf.worker.mjs', () => {
  mocks.workerLoaded = true;
  return {};
});
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument(options: unknown) {
    mocks.native(options, mocks.workerLoaded);
    return loadingTask();
  },
}));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument(options: unknown) {
    mocks.web(options);
    return loadingTask();
  },
}));

afterEach(() => {
  mocks.nativeListener = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function loadingTask() {
  return {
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
    destroy: mocks.destroy,
  };
}

const url = '/api/ebooks/file?id=abs%3A%3Aexample';

function makeReader() {
  const viewport = createRef<HTMLDivElement>();
  const controls = createRef<{ goTo: (page: number) => void }>();
  const onPage = vi.fn();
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
      <PdfPages ref={controls} viewport={viewport} url={url} resumeKey="pdf" zoom={zoom} onPage={onPage}
        speedRead={speedRead} running={false} wpm={320} onSpeedAvailability={onSpeedAvailability} onRunningChange={vi.fn()}
        onPace={vi.fn()} onExitSpeed={onExitSpeed} />
    </div>
  );
  return { viewport, controls, onPage, onSpeedAvailability, onExitSpeed, reader };
}

it('scrolls through adjacent PDF pages, preserves the selected page across zoom and resumes it on reopen', async () => {
  const { viewport, controls, onPage, reader } = makeReader();
  const { rerender, unmount } = render(reader());
  await screen.findByLabelText('Page 1 of 120');
  expect(mocks.web).toHaveBeenCalledWith({ url, withCredentials: true, enableXfa: false });
  expect(mocks.native).not.toHaveBeenCalled();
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
  const { controls, onPage, onSpeedAvailability, onExitSpeed, reader } = makeReader();
  const { rerender } = render(reader());
  await waitFor(() => expect(onSpeedAvailability).toHaveBeenLastCalledWith(true));
  rerender(reader(100, true));
  expect(screen.getByText('Once')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Next words' }));
  expect(screen.getByText('night')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Back to reading' }));
  expect(onExitSpeed).toHaveBeenCalled();
  rerender(reader());
  expect(onPage).toHaveBeenLastCalledWith(1, 120);
  act(() => controls.current!.goTo(2));
  await waitFor(() => expect(onSpeedAvailability).toHaveBeenLastCalledWith(false));
});

it('opens native PDF bytes through the authenticated binary endpoint with the local worker handler', async () => {
  mocks.nativeListener = {};
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 255, 128]);
  const request = vi.fn(async (_path: string, _options: RequestInit) => new Response(bytes));
  vi.stubGlobal('fetch', request);
  const { reader } = makeReader();
  const { unmount } = render(reader());
  await screen.findByLabelText('Page 1 of 120');
  expect(request).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'include', redirect: 'error' }));
  expect(mocks.native).toHaveBeenCalledWith(expect.objectContaining({
    data: bytes, disableWorkerRendering: true, useWorkerFetch: false, enableXfa: false,
  }), true);
  expect(mocks.native.mock.calls[0][0]).not.toHaveProperty('url');
  expect(mocks.web).not.toHaveBeenCalled();
  unmount();
  expect(request.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(mocks.destroy).toHaveBeenCalledTimes(1);
});

it('cancels the native request and ignores a late response when the reader closes', async () => {
  mocks.nativeListener = {};
  let finish!: (value: Response) => void;
  const request = vi.fn((_path: string, _options: RequestInit) => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', request);
  const { unmount } = render(makeReader().reader());
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  unmount();
  expect(request.mock.calls[0][1].signal?.aborted).toBe(true);
  await act(async () => { finish(new Response('late')); });
  expect(mocks.native).not.toHaveBeenCalled();
});

it('keeps native authentication errors out of PDF.js and does not open the raw endpoint as a link', async () => {
  mocks.nativeListener = {};
  vi.stubGlobal('fetch', vi.fn(async () => new Response('Sign in', { status: 401 })));
  render(makeReader().reader());
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not display this PDF');
  expect(screen.queryByRole('link')).toBeNull();
  expect(mocks.native).not.toHaveBeenCalled();
});
