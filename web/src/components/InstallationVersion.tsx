import { BrandMark } from './Brand';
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
    <p className="flex items-center gap-2 text-sm font-semibold">
      <BrandMark />
      {version ? `AudioStream v${version}` : unavailable ? 'Version unavailable' : 'Loading version…'}
    </p>
  );
}
