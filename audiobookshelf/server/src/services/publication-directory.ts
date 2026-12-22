import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function withPublicationDraft<T>(
  prefix: string,
  useDraft: (draft: string) => Promise<T>,
): Promise<T> {
  const draft = await mkdtemp(prefix);
  try {
    return await useDraft(draft);
  } finally {
    await rm(draft, { recursive: true, force: true });
  }
}

/** Move a finished draft on the same filesystem and verify the resulting publication. */
export async function movePublication<T>(
  draft: string,
  destination: string,
  signal: AbortSignal,
  readPublication: () => Promise<T | null>,
  missingMessage: string,
): Promise<T> {
  await chmod(draft, 0o755);
  signal.throwIfAborted();
  try {
    await run('mv', ['--no-copy', '--no-clobber', '--no-target-directory', '--', draft, destination], { signal });
  } catch (error) {
    // Another process may have moved a verified draft to the same destination.
    const published = await readPublication();
    if (published) return published;
    throw error;
  }
  const published = await readPublication();
  if (!published) throw new Error(missingMessage);
  return published;
}
