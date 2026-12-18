import { useEffect, useState } from 'react';
import {
  isIdbPhotoRef,
  extractIdbPhotoId,
  getCachedPhotoBlobUrl,
  ensurePhotoBlobObjectUrl
} from './roundsOfflineDb';

/**
 * Resuelve cualquier URL de foto de ronda (incluyendo referencias offline `idb-photo://<cid>`)
 * a una URL lista para renderizar en `<img>` (Blob URL en RAM desde IndexedDB o ruta `/api/files/.../view`).
 */
export function resolveRoundPhotoUrlSync(src?: string | null): string {
  if (!src || typeof src !== 'string') return '';
  if (!isIdbPhotoRef(src)) return src;
  const cid = extractIdbPhotoId(src);
  if (!cid) return '';
  return getCachedPhotoBlobUrl(cid) || '';
}

export function useResolvedRoundPhotoUrl(src?: string | null): string {
  const [resolved, setResolved] = useState<string>(() => resolveRoundPhotoUrlSync(src));

  useEffect(() => {
    if (!src || typeof src !== 'string') {
      setResolved('');
      return;
    }
    if (!isIdbPhotoRef(src)) {
      setResolved(src);
      return;
    }
    const cid = extractIdbPhotoId(src);
    if (!cid) {
      setResolved('');
      return;
    }
    const syncHit = getCachedPhotoBlobUrl(cid);
    if (syncHit) {
      setResolved(syncHit);
      return;
    }
    let cancelled = false;
    void ensurePhotoBlobObjectUrl(cid).then((url) => {
      if (!cancelled && url) {
        setResolved(url);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [src]);

  return resolved;
}
