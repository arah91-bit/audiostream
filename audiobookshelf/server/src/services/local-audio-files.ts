import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { PersonalImportConfig } from '../config.js';
import { checkDownloadMount } from './download-mount.js';
import { within } from './multipart-publisher.js';
import { audioExtension, type StagedAudioFile } from './staged-audio-publisher.js';

export interface LocalAudioMapping {
  remoteDirectory: string;
  completedDirectory: string;
}

export async function readAudioDownload<T>(mapping: LocalAudioMapping, read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  await checkDownloadMount(mapping.completedDirectory);
  try {
    return await read();
  } catch (error) {
    // The mount can disappear between the initial probe and an open/stat.
    // Only a failed second probe turns a missing file into an outage.
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') await checkDownloadMount(mapping.completedDirectory);
    throw error;
  }
}

function completedRoot(mapping: LocalAudioMapping) {
  return readAudioDownload(mapping, async () => {
    const directory = await realpath(mapping.completedDirectory);
    if (!(await stat(directory)).isDirectory()) throw new Error('The completed download mount is unavailable.');
    await access(directory, constants.R_OK | constants.X_OK);
    return directory;
  });
}

export function safeRelativePath(value: string): boolean {
  return typeof value === 'string' && !/[\\\u0000-\u001f\u007f]/.test(value) &&
    value.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

export async function checkLocalImportMounts(config: PersonalImportConfig): Promise<void> {
  if (!config.remoteDirectory.startsWith('/') || !safeRelativePath(config.remoteDirectory.slice(1))) {
    throw new Error('The downloader directory must use an absolute POSIX path.');
  }
  const [completed, staging, target] = await Promise.all([
    completedRoot(config), realpath(config.stagingDirectory), realpath(config.targetDirectory),
  ]);
  const [stagingInfo, targetInfo] = await Promise.all([stat(staging), stat(target)]);
  if (!stagingInfo.isDirectory() || !targetInfo.isDirectory() ||
      [staging, target].some((folder) => within(completed, folder) || within(folder, completed)) ||
      within(staging, target) || within(target, staging) || stagingInfo.dev !== targetInfo.dev) {
    throw new Error('Local import directories must be separate and work and target must share a filesystem.');
  }
  await Promise.all([
    access(staging, constants.W_OK | constants.X_OK),
    access(target, constants.W_OK | constants.X_OK),
  ]);
}

const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export async function localAudioFiles(mapping: LocalAudioMapping,
  remoteFiles: { remotePath: string; bytes: number }[]): Promise<StagedAudioFile[]> {
  if (!remoteFiles.length || remoteFiles.length > 1000) throw new Error('Invalid local audio file count.');
  const root = await completedRoot(mapping);
  const names = new Set<string>();
  const files = remoteFiles.map(({ remotePath, bytes }) => {
    const relative = path.posix.relative(mapping.remoteDirectory, remotePath);
    const extension = audioExtension(relative);
    if (!remotePath.startsWith('/') || !safeRelativePath(remotePath.slice(1)) || !safeRelativePath(relative) ||
        !extension || !Number.isSafeInteger(bytes) || bytes <= 0 || names.has(relative.toLowerCase())) {
      throw new Error('A local audio file did not match the completed download.');
    }
    names.add(relative.toLowerCase());
    return { relative, extension, bytes };
  }).sort((left, right) => order.compare(left.relative, right.relative) || left.relative.localeCompare(right.relative, 'en'));
  return files.map(({ relative, extension, bytes }) => ({
    extension, bytes,
    open: signal => readAudioDownload(mapping, async () => {
      signal.throwIfAborted();
      const entry = path.join(root, relative);
      const resolved = await realpath(entry);
      if (entry !== resolved || !within(root, resolved)) throw new Error('A local audio file escaped the completed mount.');
      const content = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const [opened, current, actualPath] = await Promise.all([
          content.stat(), lstat(entry), process.platform === 'linux' ? realpath('/proc/self/fd/' + content.fd) : realpath(entry),
        ]);
        if (!opened.isFile() || opened.size !== bytes || actualPath !== entry ||
            opened.ino !== current.ino || opened.dev !== current.dev) {
          throw new Error('A local audio file changed before import.');
        }
        const stream = content.createReadStream({ signal });
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
          headers: { 'Content-Length': String(bytes) },
        });
      } catch (error) {
        await content.close();
        throw error;
      }
    }, signal),
  }));
}
