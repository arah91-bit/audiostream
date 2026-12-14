import { expect, it, vi } from 'vitest';

// A one-page PDF with an empty content stream. Keep the worker test independent
// of network resources, platform fonts and sample documents from a library.
function singlePagePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] /Resources << >> /Contents 4 0 R >>',
    '<< /Length 0 >>\nstream\nendstream',
  ];
  let body = '%PDF-1.4\n';
  let table = 'xref\n0 5\n0000000000 65535 f \n';
  for (const [index, object] of objects.entries()) {
    table += String(body.length).padStart(10, '0') + ' 00000 n \n';
    body += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  const trailer = 'trailer\n<< /Root 1 0 R /Size 5 >>\nstartxref\n' + body.length + '\n%%EOF\n';
  return new TextEncoder().encode(body + table + trailer);
}

it('parses a PDF using the bundled legacy handler even without newer WebKit APIs or a Worker', async () => {
  const request = vi.fn();
  const worker = vi.fn(() => { throw new Error('No module workers'); });
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('Worker', worker);
  const resolvers = Object.getOwnPropertyDescriptor(Promise, 'withResolvers');
  const transfer = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'transferToFixedLength');
  try {
    Reflect.deleteProperty(Promise, 'withResolvers');
    Reflect.deleteProperty(ArrayBuffer.prototype, 'transferToFixedLength');
    const { openNativePdf } = await import('./nativePdf');
    const task = openNativePdf(singlePagePdf());
    try {
      const document = await task.promise;
      const page = await document.getPage(1);
      expect(page.getViewport({ scale: 1 })).toMatchObject({ width: 320, height: 480 });
      expect((await page.getTextContent()).items).toHaveLength(0);
      expect((globalThis as { pdfjsWorker?: { WorkerMessageHandler?: unknown } }).pdfjsWorker?.WorkerMessageHandler).toBeDefined();
      expect(worker).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    } finally {
      await task.destroy();
    }
  } finally {
    if (resolvers) Object.defineProperty(Promise, 'withResolvers', resolvers);
    else Reflect.deleteProperty(Promise, 'withResolvers');
    if (transfer) Object.defineProperty(ArrayBuffer.prototype, 'transferToFixedLength', transfer);
    else Reflect.deleteProperty(ArrayBuffer.prototype, 'transferToFixedLength');
    vi.unstubAllGlobals();
  }
});
