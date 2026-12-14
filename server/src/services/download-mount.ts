import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';

// During a FUSE restart the empty mountpoint still exists and passes access().
// Installations that opt in must see a separate filesystem at this path.
export async function checkDownloadMount(root: string) {
  if (root !== process.env.AUDIOSTREAM_DOWNLOAD_MOUNT) return;
  const unavailable = () => Object.assign(new Error('Completed downloads are temporarily offline'), { code: 'ENOTCONN' });
  try {
    const [child, parent] = await Promise.all([stat(root), stat(dirname(root))]);
    if (child.dev === parent.dev) throw unavailable();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw unavailable();
    throw error;
  }
}
