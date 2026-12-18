import { useEffect, useState } from 'react';
import {
  isIdbPhotoRef,
  extractIdbPhotoId,
  getCachedPhotoBlobUrl,
  ensurePhotoBlobObjectUrl
} from './roundsOfflineDb';

export type ImageSizeVariant = 'thumb' | 'full' | 'original';

/**
 * Añade ?size=thumb (320px WebP rápido) o ?size=full (1600px WebP nítido)
 * a URLs binarias servidas por `/api/files/...` o `/api/archivos/...`.
 * No altera URLs `data:`, `blob:` ni referencias offline `idb-photo://`.
 */
export function withImageSizeVariant(
  url?: string | null,
  variant: ImageSizeVariant = 'original'
): string {
  if (!url || typeof url !== 'string') return '';
  if (
    variant === 'original' ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    isIdbPhotoRef(url)
  ) {
    return url;
  }
  const isApiBinaryRoute =
    url.includes('/api/files/') || url.includes('/api/archivos/');
  if (!isApiBinaryRoute) return url;

  const [baseAndQuery, hashPart] = url.split('#');
  const qIdx = baseAndQuery.indexOf('?');
  const path = qIdx >= 0 ? baseAndQuery.slice(0, qIdx) : baseAndQuery;
  const search = new URLSearchParams(qIdx >= 0 ? baseAndQuery.slice(qIdx + 1) : '');
  search.set('size', variant);
  const queryString = search.toString();
  return `${path}${queryString ? `?${queryString}` : ''}${hashPart ? `#${hashPart}` : ''}`;
}

/**
 * Resuelve cualquier URL de foto de ronda (incluyendo referencias offline `idb-photo://<cid>`)
 * a una URL lista para renderizar en `<img>` (Blob URL en RAM desde IndexedDB o ruta `/api/files/.../view`).
 */
export function resolveRoundPhotoUrlSync(
  src?: string | null,
  variant: ImageSizeVariant = 'original'
): string {
  if (!src || typeof src !== 'string') return '';
  if (!isIdbPhotoRef(src)) return withImageSizeVariant(src, variant);
  const cid = extractIdbPhotoId(src);
  if (!cid) return '';
  return getCachedPhotoBlobUrl(cid) || '';
}

export function useResolvedRoundPhotoUrl(
  src?: string | null,
  variant: ImageSizeVariant = 'original'
): string {
  const [resolved, setResolved] = useState<string>(() => resolveRoundPhotoUrlSync(src, variant));

  useEffect(() => {
    if (!src || typeof src !== 'string') {
      setResolved('');
      return;
    }
    if (!isIdbPhotoRef(src)) {
      setResolved(withImageSizeVariant(src, variant));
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
  }, [src, variant]);

  return resolved;
}
