import type { DocumentFolder, UploadedDocument } from '../types';

export type WindowsViewMode =
  | 'extra_large_icons'
  | 'large_icons'
  | 'medium_icons'
  | 'small_icons'
  | 'list'
  | 'details'
  | 'tiles'
  | 'content';

export type ExplorerSortField =
  | 'native'
  | 'name'
  | 'status'
  | 'modifiedAt'
  | 'type'
  | 'size'
  | 'createdAt'
  | 'author'
  | 'category'
  | 'tags'
  | 'title';

export type ExplorerSortDirection = 'asc' | 'desc';

export type ExplorerGroupField =
  | 'none'
  | 'category'
  | 'type'
  | 'status'
  | 'author'
  | 'modifiedAt';

export type ExplorerEntry =
  | {
      kind: 'folder';
      id: string;
      folder: DocumentFolder;
      originalIndex: number;
      name: string;
      status: string;
      modifiedAt: number;
      modifiedAtIso: string;
      typeLabel: string;
      sizeBytes: number;
      sizeDisplay: string;
      createdAt: number;
      createdAtIso: string;
      author: string;
      category: string;
      tags: string[];
      tagsDisplay: string;
      title: string;
    }
  | {
      kind: 'file';
      id: string;
      doc: UploadedDocument;
      originalIndex: number;
      name: string;
      status: string;
      modifiedAt: number;
      modifiedAtIso: string;
      typeLabel: string;
      sizeBytes: number;
      sizeDisplay: string;
      createdAt: number;
      createdAtIso: string;
      author: string;
      category: string;
      tags: string[];
      tagsDisplay: string;
      title: string;
    };

export const formatExplorerFileSize = (bytes?: number): string => {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

export function inferDocumentTypeLabel(doc: UploadedDocument): string {
  const mime = (doc.mimeType || '').toLowerCase();
  const ext = (doc.originalExtension || doc.name.split('.').pop() || '').toLowerCase();
  if (doc.type === 'excel' || ['xlsx', 'xls', 'xlsm', 'xlsb', 'ods'].includes(ext)) return 'Hoja Excel (.xlsx)';
  if (doc.type === 'csv' || ext === 'csv') return 'Archivo CSV';
  if (doc.type === 'pdf' || mime === 'application/pdf' || ext === 'pdf') return 'Documento PDF';
  if (ext === 'docx' || ext === 'doc' || mime.includes('wordprocessingml') || mime === 'application/msword') return 'Documento Word';
  if (ext === 'svg' || mime.includes('svg')) return 'Imagen SVG';
  if (doc.type === 'image' || mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) {
    return `Imagen (${(ext || 'IMG').toUpperCase()})`;
  }
  if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'ogv'].includes(ext)) {
    return `Video (${(ext || 'VID').toUpperCase()})`;
  }
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'].includes(ext)) {
    return `Audio (${(ext || 'AUD').toUpperCase()})`;
  }
  if (['txt', 'json', 'log', 'md', 'markdown', 'xml', 'sql', 'yml', 'yaml'].includes(ext)) return `Texto (${ext.toUpperCase()})`;
  return ext ? `Archivo ${ext.toUpperCase()}` : 'Archivo';
}

export function inferDocumentDefaultCategory(doc: UploadedDocument): string {
  if (doc.category && doc.category.trim()) return doc.category.trim();
  const ext = (doc.originalExtension || doc.name.split('.').pop() || '').toLowerCase();
  const mime = (doc.mimeType || '').toLowerCase();
  if (doc.type === 'excel' || doc.type === 'csv' || ['xlsx', 'xls', 'csv', 'xlsm', 'xlsb'].includes(ext)) {
    return 'Hojas de Cálculo';
  }
  if (doc.type === 'pdf' || mime === 'application/pdf' || ext === 'pdf') return 'Manuales / PDF';
  if (ext === 'docx' || ext === 'doc') return 'Documentos Word';
  if (doc.type === 'image' || mime.startsWith('image/') || ext === 'svg') return 'Imágenes / Planos';
  if (mime.startsWith('video/') || mime.startsWith('audio/') || ['mp4', 'webm', 'mov', 'm4v', 'mp3', 'wav', 'ogg', 'm4a', 'aac'].includes(ext)) {
    return 'Multimedia';
  }
  return 'General';
}

function parseTimestampSafe(value?: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

export function buildUnifiedExplorerEntries(
  folders: DocumentFolder[],
  documents: UploadedDocument[],
  allFoldersCountByParent: Map<string, number>,
  allDocsByFolderId: Map<string, UploadedDocument[]>
): ExplorerEntry[] {
  const folderEntries: ExplorerEntry[] = folders.map((folder, idx) => {
    const folderDocs = allDocsByFolderId.get(folder.id) || [];
    const subCount = allFoldersCountByParent.get(folder.id) || 0;
    const totalBytes = folderDocs.reduce((acc, d) => acc + (d.sizeBytes || 0), 0);
    const createdIso = folder.createdAt || folder.updatedAt || '';
    const modifiedIso = folder.updatedAt || folder.createdAt || '';
    const tags = Array.isArray(folder.tags) ? folder.tags.filter(Boolean) : [];
    const countLabel =
      subCount > 0
        ? `${subCount} ${subCount === 1 ? 'subcarpeta' : 'subcarpetas'} · ${folderDocs.length} ${folderDocs.length === 1 ? 'archivo' : 'archivos'}`
        : `${folderDocs.length} ${folderDocs.length === 1 ? 'archivo' : 'archivos'}`;

    return {
      kind: 'folder',
      id: folder.id,
      folder,
      originalIndex: idx,
      name: folder.name || 'Carpeta sin nombre',
      status: folder.status?.trim() || 'Activa',
      modifiedAt: parseTimestampSafe(modifiedIso),
      modifiedAtIso: modifiedIso,
      typeLabel: 'Carpeta de archivos',
      sizeBytes: totalBytes,
      sizeDisplay: countLabel,
      createdAt: parseTimestampSafe(createdIso),
      createdAtIso: createdIso,
      author: folder.createdBy?.trim() || 'Equipo',
      category: folder.category?.trim() || 'Carpetas',
      tags,
      tagsDisplay: tags.join(', '),
      title: folder.title?.trim() || folder.description?.trim() || folder.name || ''
    };
  });

  const fileEntries: ExplorerEntry[] = documents.map((doc, idx) => {
    const createdIso = doc.uploadDate || doc.updatedAt || '';
    const modifiedIso = doc.updatedAt || doc.uploadDate || '';
    const tags = Array.isArray(doc.tags) ? doc.tags.filter(Boolean) : [];
    const statusText =
      doc.status?.trim() ||
      (doc.sheetsModifiedAfterRaw ? 'Editado' : 'Guardado');

    return {
      kind: 'file',
      id: doc.id,
      doc,
      originalIndex: folders.length + idx,
      name: doc.name || 'Documento sin nombre',
      status: statusText,
      modifiedAt: parseTimestampSafe(modifiedIso),
      modifiedAtIso: modifiedIso,
      typeLabel: inferDocumentTypeLabel(doc),
      sizeBytes: doc.sizeBytes || 0,
      sizeDisplay: formatExplorerFileSize(doc.sizeBytes),
      createdAt: parseTimestampSafe(createdIso),
      createdAtIso: createdIso,
      author: doc.uploadedBy?.trim() || 'Equipo',
      category: inferDocumentDefaultCategory(doc),
      tags,
      tagsDisplay: tags.join(', '),
      title: doc.title?.trim() || doc.notes?.trim() || doc.name || ''
    };
  });

  return [...folderEntries, ...fileEntries];
}

const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

export function sortExplorerEntries(
  entries: ExplorerEntry[],
  sortBy: ExplorerSortField,
  direction: ExplorerSortDirection
): ExplorerEntry[] {
  const dirMultiplier = direction === 'desc' ? -1 : 1;
  const cloned = [...entries];

  cloned.sort((a, b) => {
    if (sortBy === 'native') {
      // Respetar sortOrder persistente en PostgreSQL (carga múltiple ordenada: 1, 2, ... 10, 11)
      const orderA = a.kind === 'file' && typeof a.doc.sortOrder === 'number' && Number.isFinite(a.doc.sortOrder)
        ? a.doc.sortOrder
        : null;
      const orderB = b.kind === 'file' && typeof b.doc.sortOrder === 'number' && Number.isFinite(b.doc.sortOrder)
        ? b.doc.sortOrder
        : null;
      if (orderA !== null && orderB !== null && orderA !== orderB) {
        return (orderA - orderB) * dirMultiplier;
      }
      if (orderA !== null && orderB === null && a.kind === 'file' && b.kind === 'file') {
        return -1 * dirMultiplier;
      }
      if (orderA === null && orderB !== null && a.kind === 'file' && b.kind === 'file') {
        return 1 * dirMultiplier;
      }
      // Orden de inserción nativo: más antiguos primero, cualquier carpeta nueva o archivo subido aparece al final
      const tsA = a.createdAt || 0;
      const tsB = b.createdAt || 0;
      if (tsA !== tsB) return (tsA - tsB) * dirMultiplier;
      const nameCmp = collator.compare(a.name, b.name);
      if (nameCmp !== 0) return nameCmp * dirMultiplier;
      return (a.originalIndex - b.originalIndex) * dirMultiplier;
    }

    let cmp = 0;
    switch (sortBy) {
      case 'name':
        cmp = collator.compare(a.name, b.name);
        break;
      case 'status': {
        const hasA = Boolean(a.status && a.status.trim());
        const hasB = Boolean(b.status && b.status.trim());
        if (hasA !== hasB) return hasA ? -1 : 1;
        cmp = collator.compare(a.status || '', b.status || '');
        break;
      }
      case 'modifiedAt': {
        const hasA = a.modifiedAt > 0;
        const hasB = b.modifiedAt > 0;
        if (hasA !== hasB) return hasA ? -1 : 1;
        cmp = a.modifiedAt - b.modifiedAt;
        break;
      }
      case 'type':
        cmp = collator.compare(a.typeLabel, b.typeLabel);
        break;
      case 'size':
        cmp = a.sizeBytes - b.sizeBytes;
        break;
      case 'createdAt': {
        const hasA = a.createdAt > 0;
        const hasB = b.createdAt > 0;
        if (hasA !== hasB) return hasA ? -1 : 1;
        cmp = a.createdAt - b.createdAt;
        break;
      }
      case 'author':
        cmp = collator.compare(a.author, b.author);
        break;
      case 'category':
        cmp = collator.compare(a.category, b.category);
        break;
      case 'tags':
        cmp = collator.compare(a.tagsDisplay, b.tagsDisplay);
        break;
      case 'title':
        cmp = collator.compare(a.title, b.title);
        break;
      default:
        cmp = a.originalIndex - b.originalIndex;
    }

    if (cmp !== 0) return cmp * dirMultiplier;
    // Tie-breaker: preserve insertion order
    return a.createdAt !== b.createdAt
      ? a.createdAt - b.createdAt
      : a.originalIndex - b.originalIndex;
  });

  return cloned;
}

function getModifiedDateGroupLabel(timestampMs: number): string {
  if (!timestampMs) return 'Sin fecha';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.floor((startOfToday - timestampMs) / 86400000);
  if (timestampMs >= startOfToday) return 'Hoy';
  if (diffDays <= 7) return 'Esta semana';
  if (diffDays <= 30) return 'Este mes';
  return 'Meses anteriores';
}

export interface ExplorerEntryGroup {
  key: string;
  label: string;
  entries: ExplorerEntry[];
}

export function groupExplorerEntries(
  entries: ExplorerEntry[],
  groupBy: ExplorerGroupField
): ExplorerEntryGroup[] {
  if (groupBy === 'none') {
    return [{ key: 'all', label: '', entries }];
  }

  const groupMap = new Map<string, ExplorerEntry[]>();
  const orderedKeys: string[] = [];

  for (const entry of entries) {
    let label = 'Otros';
    switch (groupBy) {
      case 'category':
        label = entry.category || 'General';
        break;
      case 'type':
        label = entry.typeLabel || 'Archivo';
        break;
      case 'status':
        label = entry.status || 'Guardado';
        break;
      case 'author':
        label = entry.author || 'Equipo';
        break;
      case 'modifiedAt':
        label = getModifiedDateGroupLabel(entry.modifiedAt);
        break;
    }
    if (!groupMap.has(label)) {
      groupMap.set(label, []);
      orderedKeys.push(label);
    }
    groupMap.get(label)!.push(entry);
  }

  return orderedKeys.map((label) => ({
    key: label,
    label,
    entries: groupMap.get(label) || []
  }));
}
