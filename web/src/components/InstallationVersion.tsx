import { useEffect, useState } from 'react';
import { api } from '../api';

export function InstallationVersion() {
  const [version, setVersion] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api.version(controller.signal)
      .then((result) => setVersion(result.version))
      .catch(() => {
        if (!controller.signal.aborted) setUnavailable(true);
      });
    return () => controller.abort();
  }, []);

  return (
    <p className="text-sm text-zinc-400">
      {version ? `AudioStream v${version}` : unavailable ? 'Version unavailable' : 'Loading version…'}
    </p>
  );
}
