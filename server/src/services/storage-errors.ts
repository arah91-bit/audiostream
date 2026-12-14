// Linux FUSE/NFS errors. Node may expose ESTALE as "Unknown system error
// -116"; child processes such as ffmpeg report the strerror text on stderr.
const transient = new Set(['ESTALE', 'ENOTCONN', 'EIO']);
const filesystemErrnos = new Set([116, 107, 5]);
const storageDiagnostic = /(?:^|:\s*)(?:stale file handle|transport endpoint is not connected|input\/output error)\s*$/im;

export function isStorageUnavailable(error: unknown): boolean {
  const seen = new Set<object>();
  function check(value: unknown): boolean {
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    const { code, errno, stderr, cause } = value as NodeJS.ErrnoException & { stderr?: unknown };
    if (code && transient.has(code)) return true;
    // Do not retry explicit permission, path or validation failures, even if
    // they wrap another error or the filename resembles an I/O diagnostic.
    if (typeof code === 'string' && /^(?:E[A-Z0-9]+|ABORT_ERR)$/.test(code)) return false;
    if (typeof errno === 'number' && filesystemErrnos.has(Math.abs(errno))) return true;
    if (typeof code === 'string' && /^Unknown system error -(?:116|107|5)$/.test(code)) return true;
    if ((typeof stderr === 'string' || Buffer.isBuffer(stderr)) && storageDiagnostic.test(stderr.toString())) return true;
    if (value instanceof AggregateError && value.errors.length) return value.errors.every(check);
    return check(cause);
  }
  return check(error);
}
