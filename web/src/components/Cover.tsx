import { useState } from 'react';

interface Props {
  src?: string | null;
  className?: string;
  loading?: 'lazy' | 'eager';
}

// The adjacent title names the book, even when offline artwork is unavailable.
export function Cover({ src, className = '', loading }: Props) {
  const [failed, setFailed] = useState<string>();
  if (!src || src === failed) {
    return <span aria-hidden="true" className={`cover-fallback ${className}`} />;
  }
  return <img src={src} alt="" loading={loading} className={className} onError={() => setFailed(src)} />;
}
