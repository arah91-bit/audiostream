import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { offlineStorage, type OfflineWorkerManifest } from './src/offline/storageContract';

function offlineShell(): Plugin {
  const readWebFile = (path: string) => readFileSync(new URL(path, import.meta.url));
  const integrity = (contents: string | Uint8Array) =>
    `sha256-${createHash('sha256').update(contents).digest('base64')}`;

  return {
    name: 'audiostream-offline-shell',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        if (!bundle['index.html']) {
          this.error('Cannot generate the offline shell without index.html.');
        }
        const assets: Record<string, string> = {};
        for (const file of Object.values(bundle)) {
          if (file.fileName.endsWith('.map')) continue;
          const path = file.fileName === 'index.html' ? '/' : `/${file.fileName}`;
          assets[path] = integrity(file.type === 'chunk' ? file.code : file.source);
        }
        for (const path of ['manifest.webmanifest', 'icon.svg']) {
          assets[`/${path}`] = integrity(readWebFile(`./public/${path}`));
        }
        const template = readWebFile('./sw.js').toString('utf8');
        const version = createHash('sha256')
          .update(template)
          .update(JSON.stringify({ assets, storage: offlineStorage }))
          .digest('hex');
        const manifest: OfflineWorkerManifest = {
          cacheName: `audiostream-shell-v2:${version}`,
          assets,
          storage: offlineStorage,
        };
        this.emitFile({
          type: 'asset',
          fileName: 'sw.js',
          source: template.replace('__AUDIOSTREAM_WORKER_MANIFEST__', JSON.stringify(manifest)),
        });
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), offlineShell()],
  resolve: { alias: [{ find: /^hls\.js$/, replacement: 'hls.js/light' }] },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:5058',
        changeOrigin: true,
      },
    },
  },
});
