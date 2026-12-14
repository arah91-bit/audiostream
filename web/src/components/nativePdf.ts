import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
// PDF.js detects the registered handler and uses a loopback port on the
// main thread. WKWebView's packaged scheme cannot start a module worker.
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';

// The legacy build still calls these APIs, which arrived in Safari 17.4.
// Keep the compatibility code in the lazily loaded native reader only.
function supportEarlierWebViews() {
  if (!('withResolvers' in Promise)) {
    Object.defineProperty(Promise, 'withResolvers', {
      configurable: true, writable: true,
      value<T>(this: PromiseConstructor) {
        let resolve!: (value: T | PromiseLike<T>) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new this<T>((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
      },
    });
  }
  if (!('transferToFixedLength' in ArrayBuffer.prototype)) {
    Object.defineProperty(ArrayBuffer.prototype, 'transferToFixedLength', {
      configurable: true, writable: true,
      value(this: ArrayBuffer, size: number = this.byteLength) {
        const bytes = new Uint8Array(size);
        bytes.set(new Uint8Array(this, 0, Math.min(bytes.length, this.byteLength)));
        structuredClone(this, { transfer: [this] });
        return bytes.buffer;
      },
    });
  }
}

export function openNativePdf(data: Uint8Array) {
  supportEarlierWebViews();
  return getDocument({
    data, enableXfa: false, useWorkerFetch: false,
    disableWorkerRendering: true, isOffscreenCanvasSupported: false,
  });
}
