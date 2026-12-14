import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { LocalSabnzbd } from '../clients/local-sabnzbd.js';
import { localAudioFiles, readAudioDownload, safeRelativePath, type LocalAudioMapping } from './local-audio-files.js';
import { audioExtension, type StagedAudioFile } from './staged-audio-publisher.js';

async function completedFiles(mapping: LocalAudioMapping, storage: string, signal: AbortSignal): Promise<StagedAudioFile[]> {
  const relative = path.posix.relative(mapping.remoteDirectory, storage);
  if (!storage.startsWith('/') || !safeRelativePath(storage.slice(1)) || !safeRelativePath(relative)) {
    throw new Error('Local SABnzbd completed media is outside the mounted directory.');
  }
  const root = await realpath(mapping.completedDirectory);
  if (!(await stat(root)).isDirectory()) throw new Error('The SABnzbd completed media mount is unavailable.');
  const completed = path.join(root, relative);
  if (completed !== await realpath(completed)) throw new Error('Local SABnzbd completed media contains a linked path.');

  const files: { remotePath: string; bytes: number }[] = [];
  let inspected = 0;
  const collect = async (entry: string, remotePath: string, depth: number): Promise<void> => {
    signal.throwIfAborted();
    if (++inspected > 5000 || depth > 20) throw new Error('The SABnzbd download contains too many entries.');
    if (entry !== await realpath(entry)) throw new Error('Local SABnzbd completed media contains a linked path.');
    const info = await lstat(entry);
    if (info.isDirectory()) {
      for (const name of await readdir(entry)) {
        if (!safeRelativePath(name)) throw new Error('The SABnzbd download contains an invalid filename.');
        await collect(path.join(entry, name), path.posix.join(remotePath, name), depth + 1);
      }
    } else if (!info.isFile()) {
      throw new Error('Local SABnzbd completed media contains an unsupported entry.');
    } else if (audioExtension(remotePath)) {
      files.push({ remotePath, bytes: info.size });
    }
  };
  await collect(completed, storage, 0);
  return localAudioFiles(mapping, files);
}

export function createSabnzbdAdapter(settings: Readonly<Record<string, string>>, mapping: LocalAudioMapping,
  signal: AbortSignal) {
  const sab = new LocalSabnzbd(settings, signal);
  return {
    find: (tag: string) => sab.find(tag),
    add: (tag: string, payload: string | Uint8Array<ArrayBuffer>) => sab.add(tag, payload),
    async inspect(id: string): Promise<{ progress: number; files?: StagedAudioFile[] } | null> {
      const status = await sab.inspect(id);
      if (!status) return null;
      const { storage } = status;
      if (!storage) return { progress: status.progress };
      try {
        const files = await readAudioDownload(mapping, () => completedFiles(mapping, storage, signal), signal);
        return { progress: 100, files };
      } catch (cause) {
        throw new Error('Local SABnzbd did not produce safely mounted, complete audiobook files.', { cause });
      }
    },
  };
}
