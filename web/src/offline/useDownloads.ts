import { useEffect, useState } from 'react';
import type { OfflineDownloadRecord } from '@audiostream/shared';
import { nativeListener } from '../androidListener';
import { checkDownload, nativeCopies, type DownloadCheck } from './downloadCheck';

export function useDownloads(downloads: OfflineDownloadRecord[] | undefined, refresh: string) {
  const [shellReady, setShellReady] = useState(false);
  const [checks, setChecks] = useState(new Map<OfflineDownloadRecord, DownloadCheck>());

  useEffect(() => {
    if (!downloads?.length) return;
    const records = downloads;
    setChecks(previous => new Map([...previous].filter(([record]) => records.includes(record))));
    const controller = new AbortController();
    const { signal } = controller;
    async function checkFiles() {
      const native = await nativeCopies(signal).catch(() => null);
      for (const record of records) {
        if (signal.aborted) return;
        const result = await checkDownload(record, native, signal);
        if (!signal.aborted) setChecks(current => new Map(current).set(record, result));
      }
    }
    void checkFiles();
    return () => controller.abort();
  }, [downloads, refresh]);

  useEffect(() => {
    const worker = navigator.serviceWorker;
    if (!worker || !downloads) return;

    let replyPort: MessagePort | undefined;
    function checkShell() {
      replyPort?.close();
      setShellReady(false);
      if (!worker.controller) return;

      const channel = new MessageChannel();
      replyPort = channel.port1;
      channel.port1.onmessage = (event) => {
        setShellReady(event.data === true);
        channel.port1.close();
      };
      worker.controller.postMessage('audiostream:shell-ready', [channel.port2]);
    }

    worker.addEventListener('controllerchange', checkShell);
    checkShell();
    return () => {
      worker.removeEventListener('controllerchange', checkShell);
      replyPort?.close();
    };
  }, [!!downloads]);

  return { checks, shellReady: Boolean(nativeListener || shellReady) };
}

export type Downloads = ReturnType<typeof useDownloads>;

export function deviceStatus(files: Downloads, record?: OfflineDownloadRecord) {
  if (!record) return '';
  const result = files.checks.get(record);
  if (!result) return 'Checking files…';
  if (result.audio === 'missing') return 'Incomplete audio';
  if (result.audio === 'unsupported') return 'Streaming required';
  if (result.audio !== 'ready') return 'Playback unverified';
  return files.shellReady ? 'Available offline' : 'Open online to finish setup';
}
