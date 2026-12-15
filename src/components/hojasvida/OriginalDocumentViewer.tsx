import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Workbook, type WorkbookInstance } from '@fortune-sheet/react';
import type { Op, Sheet as FortuneSheet } from '@fortune-sheet/core';
import '@fortune-sheet/react/dist/index.css';
import { renderAsync as renderDocxAsync } from 'docx-preview';
import JSZip from 'jszip';
import DOMPurify from 'dompurify';
import { useMaintenance } from '../../context/MaintenanceContext';
import { DoubleConfirmDeleteModal } from '../common/DoubleConfirmDeleteModal';
import { isAdminUserRecord } from '../../utils/taskVisibility';
import {
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  File as FileIcon,
  Trash2,
  Maximize2,
  Minimize2,
  Upload,
  User,
  Folder,
  FolderPlus,
  ArrowLeft,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  ExternalLink,
  Edit3,
  FolderInput,
  Check,
  FilePlus2,
  Loader2,
  Database,
  AlertCircle,
  X,
  AlignCenter,
  LayoutGrid,
  List,
  Printer,
  ArrowUpDown,
  Eye,
  Info,
  PanelRight,
  Monitor,
  Grid2X2,
  Grid3X3,
  TableProperties,
  Columns2,
  AlignJustify,
  Tag,
  Layers,
  ArrowUp,
  ArrowDown,
  Save,
  Download,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  RotateCw,
  Scan,
  Film,
  Music
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { UploadedDocument, DocumentFolder, UploadedDocumentSheet } from '../../types';
import {
  openDocumentInComputerExcel,
  rebuildWorkbookBase64FromDocOffThread,
  rebuildWorkbookBufferFromDoc,
  arrayBufferToBase64DataUrl,
  formatNumberWithExcelNumFmt,
  inferMimeFromFile
} from '../../utils/excelEngine';
import {
  getCachedDocumentBinary,
  setCachedDocumentBinary,
  loadDocumentBinary,
  loadDocumentBinaryDetailed,
  invalidateCachedDocumentBinary
} from '../../utils/documentBinaryCache';
import { PdfCanvasViewer } from './PdfCanvasViewer';
import {
  uploadedDocToFortuneSheets,
  fortuneSheetsToUploadedSheets
} from '../../utils/fortuneSheetAdapter';
import {
  WindowsViewMode,
  ExplorerSortField,
  ExplorerSortDirection,
  ExplorerGroupField,
  ExplorerEntry,
  buildUnifiedExplorerEntries,
  sortExplorerEntries,
  groupExplorerEntries
} from '../../utils/fileExplorerUtils';

interface OriginalDocumentViewerProps {
  documents: UploadedDocument[];
  activeDocId?: string;
  viewerOpenTick?: number;
  onSelectDocument: (docId: string) => void;
  onUpdateDocument?: (doc: UploadedDocument, options?: { silent?: boolean; omitRawBase64?: boolean; skipGlobalSyncBadge?: boolean }) => Promise<boolean | void> | void;
  onMoveDocument?: (docId: string, folderId: string | null) => Promise<void> | void;
  onDeleteDocument: (docId: string) => Promise<void>;
  onClearAllDocuments?: () => Promise<void>;
  onTriggerUpload: () => void;
  onTriggerCreateExcel?: () => void;
  onQuickUploadFiles?: (files: File[]) => Promise<void>;
  folders: DocumentFolder[];
  onCreateFolder: (name: string, color?: string, description?: string, parentFolderId?: string | null) => Promise<DocumentFolder | void> | void;
  onUpdateFolder?: (folderId: string, updates: Partial<DocumentFolder>) => Promise<void> | void;
  onDeleteFolder: (folderId: string) => void;
  activeFolderId: string | null;
  onSelectFolder: (folderId: string | null) => void;
  canDeleteRecords?: boolean;
}

const FOLDER_COLOR_STYLES: Record<string, { bg: string; text: string; border: string; badge: string }> = {
  amber: { bg: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200', badge: 'bg-amber-500' },
  emerald: { bg: 'bg-emerald-50', text: 'text-emerald-700', border: 'border-emerald-200', badge: 'bg-emerald-600' },
  blue: { bg: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200', badge: 'bg-blue-600' },
  indigo: { bg: 'bg-indigo-50', text: 'text-indigo-700', border: 'border-indigo-200', badge: 'bg-indigo-600' },
  rose: { bg: 'bg-rose-50', text: 'text-rose-700', border: 'border-rose-200', badge: 'bg-rose-600' },
  slate: { bg: 'bg-slate-100', text: 'text-slate-700', border: 'border-slate-300', badge: 'bg-slate-600' },
};

const formatFileSize = (bytes?: number): string => {
  if (!bytes || bytes <= 0) return 'Tamaño original';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

type SaveBadgeStatus = 'idle' | 'saving' | 'saved' | 'error';

type DocVisualType = 'spreadsheet' | 'pdf' | 'image' | 'svg' | 'word' | 'text' | 'video' | 'audio' | 'other';

const getDocVisualType = (doc: UploadedDocument): DocVisualType => {
  const mime = (doc.mimeType || '').toLowerCase();
  const ext = (doc.originalExtension || doc.name.split('.').pop() || '').toLowerCase();
  if (doc.type === 'excel' || doc.type === 'csv' || ['xlsx', 'xls', 'csv', 'xlsm', 'xlsb', 'ods'].includes(ext)) {
    return 'spreadsheet';
  }
  if (doc.type === 'pdf' || mime === 'application/pdf' || ext === 'pdf') {
    return 'pdf';
  }
  if (ext === 'svg' || mime.includes('svg')) {
    return 'svg';
  }
  if (doc.type === 'image' || mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) {
    return 'image';
  }
  if (['mp4', 'webm', 'mov', 'm4v', 'ogv'].includes(ext) || mime.startsWith('video/')) {
    return 'video';
  }
  if (['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'].includes(ext) || mime.startsWith('audio/')) {
    return 'audio';
  }
  if (
    ext === 'docx' ||
    ext === 'doc' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime === 'application/msword'
  ) {
    return 'word';
  }
  if (
    ['txt', 'json', 'log', 'md', 'markdown', 'xml', 'ini', 'yaml', 'yml', 'conf', 'sql', 'js', 'ts', 'css', 'env'].includes(ext) ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    (mime.startsWith('text/') && !mime.includes('html') && !mime.includes('svg'))
  ) {
    return 'text';
  }
  return 'other';
};

const base64ToArrayBufferSafe = (raw: string): ArrayBuffer => {
  const cleaned = raw.includes(',') ? raw.split(',')[1] : raw;
  const binStr = atob(cleaned);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes.buffer;
};

const NON_MUTATING_OP_ROOTS = new Set([
  'luckysheet_select_save',
  'luckysheet_selection_range',
  'luckysheet_alternateformat_save',
  'visibledatarow',
  'visibledatacolumn',
  'ch_width',
  'rh_height',
  'scrollLeft',
  'scrollTop',
  'zoomRatio',
  'status',
  'order',
  'calcChain',
  'filter_select'
]);

const isRealSheetMutationOp = (op: Op): boolean => {
  if (!op || typeof op !== 'object') return false;
  if (
    op.op === 'insertRowCol' ||
    op.op === 'deleteRowCol' ||
    op.op === 'addSheet' ||
    op.op === 'deleteSheet'
  ) {
    return true;
  }
  const rootKey = op.path && op.path.length > 0 ? String(op.path[0]) : '';
  if (NON_MUTATING_OP_ROOTS.has(rootKey)) return false;
  return (
    rootKey === 'data' ||
    rootKey === 'celldata' ||
    rootKey === 'config' ||
    rootKey === 'images' ||
    rootKey === 'defaultRowHeight' ||
    rootKey === 'defaultColWidth' ||
    rootKey === 'row' ||
    rootKey === 'column' ||
    rootKey === 'name' ||
    rootKey === 'frozen' ||
    rootKey === 'showGridLines' ||
    rootKey === 'hyperlink'
  );
};

const computeSheetsContentSignature = (sheets?: UploadedDocumentSheet[]): string => {
  if (!Array.isArray(sheets) || sheets.length === 0) return '[]';
  try {
    return JSON.stringify(
      sheets.map((s) => ({
        n: s.name,
        tc: s.tabColor || null,
        r: s.rows,
        f: s.cellFormulas || null,
        st: s.cellStyles || null,
        dv: s.cellDisplayValues || null,
        im: s.images ? s.images.map((img) => ({ id: img.id, l: img.left, t: img.top, w: img.width, h: img.height })) : null,
        m: s.merges || null,
        cw: s.colWidths || null,
        rh: s.rowHeights || null,
        gl: s.showGridLines ?? true,
        fr: s.frozenRows || 0,
        fc: s.frozenCols || 0
      }))
    );
  } catch {
    return String(Date.now());
  }
};

const AUTOSAVE_DEBOUNCE_MS = 1500;
const SCROLL_IDLE_COOLDOWN_MS = 220;
const SAVED_DISPLAY_DURATION_MS = 2000;
const AUTO_CENTER_STORAGE_KEY = 'hdv_excel_auto_center';
const WIN_VIEW_MODE_KEY = 'hdv_win_view_mode';
const WIN_SORT_FIELD_KEY = 'hdv_win_sort_field';
const WIN_SORT_DIR_KEY = 'hdv_win_sort_dir';
const WIN_GROUP_FIELD_KEY = 'hdv_win_group_field';
const WIN_DETAILS_PANE_KEY = 'hdv_win_details_pane';
const WIN_PREVIEW_PANE_KEY = 'hdv_win_preview_pane';

// Memoized FortuneSheet wrapper so parent UI/status changes never force grid re-renders during scrolling
const MemoizedFortuneWorkbook = React.memo<{
  workbookRef: React.RefObject<WorkbookInstance | null>;
  sessionKey: string;
  seedSheets: FortuneSheet[];
  hooks: { afterUpdateCell?: (row: number, column: number, oldValue: any, newValue: any) => void };
  onOp: (ops: Op[]) => void;
  onChange: (sheets: FortuneSheet[]) => void;
}>(
  ({ workbookRef, sessionKey, seedSheets, hooks, onOp, onChange }) => (
    <Workbook
      ref={workbookRef}
      key={sessionKey}
      data={seedSheets}
      hooks={hooks}
      onOp={onOp}
      onChange={onChange}
      showToolbar
      showFormulaBar
      showSheetTabs
      lang="es"
    />
  ),
  (prev, next) =>
    prev.sessionKey === next.sessionKey &&
    prev.seedSheets === next.seedSheets &&
    prev.hooks === next.hooks &&
    prev.onOp === next.onOp &&
    prev.onChange === next.onChange
);

// Centered header indicator subscribed via ref so typing/autosave never shifts headers or causes screen flicker
const SaveStatusBadge: React.FC<{
  subscribe: (fn: (status: SaveBadgeStatus) => void) => () => void;
  initialStatus: SaveBadgeStatus;
}> = React.memo(({ subscribe, initialStatus }) => {
  const [status, setStatus] = useState<SaveBadgeStatus>(initialStatus);
  useEffect(() => subscribe(setStatus), [subscribe]);

  return (
    <div
      className={`pointer-events-none select-none inline-flex items-center justify-center transition-opacity duration-200 ${
        status === 'idle' ? 'opacity-0' : 'opacity-100'
      }`}
      aria-live="polite"
      aria-hidden={status === 'idle'}
    >
      {status === 'saving' ? (
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold text-sky-900 bg-sky-50/95 border border-sky-200 shadow-xs whitespace-nowrap">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
          <span>Guardando cambios...</span>
        </div>
      ) : status === 'saved' ? (
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-bold text-emerald-900 bg-emerald-50/95 border border-emerald-200 shadow-xs whitespace-nowrap">
          <Check className="w-3.5 h-3.5 text-emerald-600" />
          <span>Guardado en PostgreSQL</span>
        </div>
      ) : status === 'error' ? (
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-bold text-rose-900 bg-rose-50/95 border border-rose-200 shadow-xs whitespace-nowrap">
          <AlertCircle className="w-3.5 h-3.5 text-rose-600" />
          <span>Error al guardar en PostgreSQL</span>
        </div>
      ) : (
        <span className="h-[26px]" />
      )}
    </div>
  );
});

type PrintPayload =
  | { kind: 'spreadsheet'; title: string; sheets: UploadedDocumentSheet[] }
  | { kind: 'pdf'; title: string; pages: string[] }
  | { kind: 'word'; title: string; html: string }
  | { kind: 'text'; title: string; text: string }
  | { kind: 'image'; title: string; src: string };

const PrintableDocumentOverlay: React.FC<{ payload: PrintPayload | null }> = React.memo(({ payload }) => {
  const [portalEl, setPortalEl] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    let el = document.getElementById('hdv-print-root');
    if (!el) {
      el = document.createElement('div');
      el.id = 'hdv-print-root';
      document.body.appendChild(el);
    }
    setPortalEl(el);
  }, []);

  if (!portalEl || !payload) return null;

  return createPortal(
    <div className="p-4 text-slate-900 bg-white">
      {payload.kind === 'spreadsheet' && (
        <div className="space-y-6">
          {payload.sheets.map((sheet, sIdx) => {
            const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
            const numCols = Math.max(
              sheet.totalColumns || 0,
              sheet.headers?.length || 0,
              ...rows.map(r => (Array.isArray(r) ? r.length : 0)),
              1
            );
            const mergeOriginMap = new Map<string, { rowSpan: number; colSpan: number }>();
            const coveredSet = new Set<string>();
            for (const m of sheet.merges || []) {
              const rs = Math.max(1, m.endRow - m.startRow + 1);
              const cs = Math.max(1, m.endCol - m.startCol + 1);
              mergeOriginMap.set(`${m.startRow}-${m.startCol}`, { rowSpan: rs, colSpan: cs });
              for (let r = m.startRow; r <= m.endRow; r++) {
                for (let c = m.startCol; c <= m.endCol; c++) {
                  if (r !== m.startRow || c !== m.startCol) {
                    coveredSet.add(`${r}-${c}`);
                  }
                }
              }
            }
            const showGrid = sheet.showGridLines !== false;

            return (
              <div key={`${sheet.name}-${sIdx}`} className="hdv-print-sheet">
                <div className="mb-2 pb-1 border-b border-slate-300 flex items-center justify-between text-xs font-bold text-slate-700">
                  <span>{payload.title} — {sheet.name || `Hoja ${sIdx + 1}`}</span>
                  <span>{rows.length} filas</span>
                </div>
                <div style={{ position: 'relative' }}>
                  {Array.isArray(sheet.images) && sheet.images.length > 0 && (
                    <div className="mb-2 flex items-center gap-3 flex-wrap">
                      {sheet.images.map((img, iIdx) => (
                        <img
                          key={img.id || iIdx}
                          src={img.src}
                          alt={`Logo ${iIdx + 1}`}
                          draggable={false}
                          onContextMenu={(e) => e.preventDefault()}
                          onDragStart={(e) => e.preventDefault()}
                          className="select-none pointer-events-none"
                          style={{
                            maxWidth: `${Math.min(260, Math.max(48, img.width || 120))}px`,
                            maxHeight: `${Math.min(110, Math.max(32, img.height || 60))}px`,
                            objectFit: 'contain'
                          }}
                        />
                      ))}
                    </div>
                  )}
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '10px' }}>
                    <tbody>
                      {rows.map((row, rIdx) => {
                        const rHeight = sheet.rowHeights?.[rIdx];
                        return (
                          <tr key={rIdx} style={rHeight ? { height: `${rHeight}px` } : undefined}>
                            {Array.from({ length: numCols }).map((_, cIdx) => {
                              const key = `${rIdx}-${cIdx}`;
                              if (coveredSet.has(key)) return null;
                              const merge = mergeOriginMap.get(key);
                              const st = sheet.cellStyles?.[key];
                              const disp = sheet.cellDisplayValues?.[key];
                              const rawVal = Array.isArray(row) ? row[cIdx] : '';
                              const numFmtDisp =
                                typeof rawVal === 'number' && st?.numFmt
                                  ? formatNumberWithExcelNumFmt(rawVal, st.numFmt)
                                  : undefined;
                              const text =
                                disp !== undefined && disp !== ''
                                  ? disp
                                  : numFmtDisp !== undefined
                                    ? numFmtDisp
                                    : (rawVal !== null && rawVal !== undefined ? String(rawVal) : '');
                              const colW = sheet.colWidths?.[cIdx];
                              const defaultBorder = showGrid ? '1px solid #cbd5e1' : 'none';
                              const cellStyle: React.CSSProperties = {
                                padding: '3px 5px',
                                backgroundColor: st?.bgColor || undefined,
                                color: st?.textColor || '#0f172a',
                                fontWeight: st?.bold ? 700 : 400,
                                fontStyle: st?.italic ? 'italic' : 'normal',
                                textDecoration: [st?.underline ? 'underline' : '', st?.strike ? 'line-through' : ''].filter(Boolean).join(' ') || undefined,
                                fontSize: st?.fontSize ? `${Math.max(8, st.fontSize)}px` : '10px',
                                fontFamily: st?.fontFamily || undefined,
                                textAlign: st?.align || undefined,
                                verticalAlign: st?.valign || 'middle',
                                whiteSpace: st?.wrapText ? 'pre-wrap' : 'nowrap',
                                borderTop: st?.borderTop || defaultBorder,
                                borderRight: st?.borderRight || defaultBorder,
                                borderBottom: st?.borderBottom || defaultBorder,
                                borderLeft: st?.borderLeft || defaultBorder,
                                width: colW ? `${colW}px` : undefined
                              };
                              return (
                                <td
                                  key={cIdx}
                                  rowSpan={merge?.rowSpan}
                                  colSpan={merge?.colSpan}
                                  style={cellStyle}
                                >
                                  {text}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {payload.kind === 'word' && (
        <div className="max-w-3xl mx-auto">
          <div className="mb-4 pb-2 border-b border-slate-300 font-bold text-sm">{payload.title}</div>
          <div
            className="prose prose-sm max-w-none leading-relaxed"
            dangerouslySetInnerHTML={{ __html: payload.html }}
          />
        </div>
      )}

      {payload.kind === 'text' && (
        <div>
          <div className="mb-3 pb-2 border-b border-slate-300 font-bold text-sm">{payload.title}</div>
          <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{payload.text}</pre>
        </div>
      )}

      {payload.kind === 'pdf' && (
        <div className="space-y-4">
          {payload.pages.map((pageSrc, pIdx) => (
            <div key={pIdx} className="text-center break-after-page">
              <img src={pageSrc} alt={`${payload.title} - Página ${pIdx + 1}`} className="max-w-full mx-auto object-contain" />
            </div>
          ))}
        </div>
      )}

      {payload.kind === 'image' && (
        <div className="text-center">
          <div className="mb-3 font-bold text-xs text-slate-600">{payload.title}</div>
          <img src={payload.src} alt={payload.title} className="max-w-full max-h-[92vh] mx-auto object-contain" />
        </div>
      )}
    </div>,
    portalEl
  );
});

export const OriginalDocumentViewer: React.FC<OriginalDocumentViewerProps> = ({
  documents,
  activeDocId,
  viewerOpenTick = 0,
  onSelectDocument,
  onUpdateDocument,
  onMoveDocument,
  onDeleteDocument,
  onClearAllDocuments,
  onTriggerUpload,
  onTriggerCreateExcel,
  onQuickUploadFiles,
  folders = [],
  onCreateFolder,
  onUpdateFolder,
  onDeleteFolder,
  activeFolderId,
  onSelectFolder,
  canDeleteRecords = true
}) => {
  const {
    notify,
    ensureUploadedDocumentLoaded,
    flushUploadedDocumentKeepalive,
    selectedTab,
    currentUser,
    isAdmin,
    canDeleteRecords: ctxCanDeleteRecords
  } = useMaintenance();
  const strictCanDelete = Boolean(
    (currentUser ? isAdminUserRecord(currentUser) : isAdmin) &&
      ctxCanDeleteRecords &&
      canDeleteRecords
  );
  const [isViewerModalOpen, setIsViewerModalOpen] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  useEffect(() => {
    if (viewerOpenTick > 0) {
      setIsViewerModalOpen(true);
    }
  }, [viewerOpenTick]);

  // Folder modals
  const [isNewFolderModalOpen, setIsNewFolderModalOpen] = useState(false);
  const [newFolderNameInput, setNewFolderNameInput] = useState('');
  const [newFolderColor, setNewFolderColor] = useState('amber');
  const [newFolderDesc, setNewFolderDesc] = useState('');
  const [newFolderParentId, setNewFolderParentId] = useState<string | null>(null);

  // Rename folder inline
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameFolderInput, setRenameFolderInput] = useState('');

  // Drag & Drop state on viewer
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  // Optimistic / debounced autosave state for FortuneSheet (explícito en 'idle' al abrir)
  const [draftDoc, setDraftDoc] = useState<UploadedDocument | null>(null);
  const saveStatusRef = useRef<SaveBadgeStatus>('idle');
  const saveStatusListenersRef = useRef<Set<(status: SaveBadgeStatus) => void>>(new Set());
  const subscribeSaveStatus = useCallback((fn: (status: SaveBadgeStatus) => void) => {
    saveStatusListenersRef.current.add(fn);
    return () => {
      saveStatusListenersRef.current.delete(fn);
    };
  }, []);
  const notifySaveStatus = useCallback((next: SaveBadgeStatus) => {
    if (saveStatusRef.current === next) return;
    saveStatusRef.current = next;
    saveStatusListenersRef.current.forEach(fn => {
      try { fn(next); } catch {}
    });
  }, []);

  const [isHydratingDoc, setIsHydratingDoc] = useState<boolean>(false);
  const [workbookSessionKey, setWorkbookSessionKey] = useState<string>('');
  const [workbookSeedSheets, setWorkbookSeedSheets] = useState<FortuneSheet[]>([]);
  const [docxHtml, setDocxHtml] = useState<string>('');
  const [docxRenderedOk, setDocxRenderedOk] = useState<boolean>(false);
  const docxBodyRef = useRef<HTMLDivElement>(null);
  const docxStyleRef = useRef<HTMLDivElement>(null);
  const [structuredPreviewSections, setStructuredPreviewSections] = useState<Array<{ title: string; body: string }>>([]);
  const [svgSanitizedHtml, setSvgSanitizedHtml] = useState<string>('');
  const [textPreviewContent, setTextPreviewContent] = useState<string>('');
  const [isDecodingPreview, setIsDecodingPreview] = useState<boolean>(false);
  const [mediaZoom, setMediaZoom] = useState<number>(1);
  const [sheetZoom, setSheetZoom] = useState<number>(1);
  const [mediaRotation, setMediaRotation] = useState<number>(0);
  const [pendingDeleteAction, setPendingDeleteAction] = useState<
    | { kind: 'document'; id: string; name: string }
    | { kind: 'folder'; id: string; name: string; targetDest: string }
    | { kind: 'clear_all'; count: number }
    | null
  >(null);
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartZoomRef = useRef<number>(1);
  const [printPayload, setPrintPayload] = useState<PrintPayload | null>(null);
  const [missingBinaryError, setMissingBinaryError] = useState<string | null>(null);
  const [isReplacingBinary, setIsReplacingBinary] = useState<boolean>(false);
  const replaceBinaryInputRef = useRef<HTMLInputElement | null>(null);

  // Windows Explorer state: 8 visual modes, Sort (10+ criteria + native insertion), Group By, Details & Preview panes
  const [winViewMode, setWinViewMode] = useState<WindowsViewMode>(() => {
    try {
      const saved = localStorage.getItem(WIN_VIEW_MODE_KEY) as WindowsViewMode | null;
      const valid: WindowsViewMode[] = [
        'extra_large_icons',
        'large_icons',
        'medium_icons',
        'small_icons',
        'list',
        'details',
        'tiles',
        'content'
      ];
      return saved && valid.includes(saved) ? saved : 'medium_icons';
    } catch {
      return 'medium_icons';
    }
  });
  const [sortBy, setSortBy] = useState<ExplorerSortField>(() => {
    try {
      return (localStorage.getItem(WIN_SORT_FIELD_KEY) as ExplorerSortField) || 'native';
    } catch {
      return 'native';
    }
  });
  const [sortDirection, setSortDirection] = useState<ExplorerSortDirection>(() => {
    try {
      return localStorage.getItem(WIN_SORT_DIR_KEY) === 'desc' ? 'desc' : 'asc';
    } catch {
      return 'asc';
    }
  });
  const [groupBy, setGroupBy] = useState<ExplorerGroupField>(() => {
    try {
      return (localStorage.getItem(WIN_GROUP_FIELD_KEY) as ExplorerGroupField) || 'none';
    } catch {
      return 'none';
    }
  });
  const [showDetailsPane, setShowDetailsPane] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WIN_DETAILS_PANE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [showPreviewPane, setShowPreviewPane] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WIN_PREVIEW_PANE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const [isViewMenuOpen, setIsViewMenuOpen] = useState(false);
  const [isSortMenuOpen, setIsSortMenuOpen] = useState(false);
  const [showMoreSortFields, setShowMoreSortFields] = useState(false);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const viewTriggerRef = useRef<HTMLButtonElement>(null);
  const sortTriggerRef = useRef<HTMLButtonElement>(null);
  const dropdownScrollDragRef = useRef(false);
  const [sortMenuPlacement, setSortMenuPlacement] = useState<{ openUpward: boolean; maxHeight: number }>({
    openUpward: false,
    maxHeight: 340
  });
  const [viewMenuPlacement, setViewMenuPlacement] = useState<{ openUpward: boolean; maxHeight: number }>({
    openUpward: false,
    maxHeight: 340
  });

  const computeExplorerMenuPlacement = useCallback((triggerEl: HTMLElement | null) => {
    if (!triggerEl) return { openUpward: false, maxHeight: 320 };
    const triggerRect = triggerEl.getBoundingClientRect();
    const appMain = document.getElementById('app-main-container') || document.querySelector('main');
    const headerEl = document.querySelector('header');
    const containerRect = appMain ? appMain.getBoundingClientRect() : null;
    const headerBottom = headerEl ? headerEl.getBoundingClientRect().bottom : 0;

    const topBoundary = Math.max(12, headerBottom + 8, containerRect ? containerRect.top + 8 : 12);
    const bottomBoundary = Math.min(
      window.innerHeight - 12,
      containerRect ? containerRect.bottom - 12 : window.innerHeight - 12
    );

    const spaceBelow = Math.max(0, Math.floor(bottomBoundary - triggerRect.bottom - 6));
    const spaceAbove = Math.max(0, Math.floor(triggerRect.top - topBoundary - 6));

    const openUpward = spaceBelow < 180 && spaceAbove > spaceBelow;
    const chosenSpace = openUpward ? spaceAbove : spaceBelow;
    return {
      openUpward,
      maxHeight: Math.max(120, Math.min(440, chosenSpace))
    };
  }, []);

  const [selectedExplorerKey, setSelectedExplorerKey] = useState<string | null>(null);
  const [metaCategoryInput, setMetaCategoryInput] = useState('');
  const [metaStatusInput, setMetaStatusInput] = useState('');
  const [metaTagsInput, setMetaTagsInput] = useState('');
  const [metaTitleInput, setMetaTitleInput] = useState('');

  useEffect(() => {
    if (!isViewMenuOpen && !isSortMenuOpen) return;
    const updatePlacements = () => {
      if (isSortMenuOpen) setSortMenuPlacement(computeExplorerMenuPlacement(sortTriggerRef.current));
      if (isViewMenuOpen) setViewMenuPlacement(computeExplorerMenuPlacement(viewTriggerRef.current));
    };
    updatePlacements();

    const handleOutside = (e: Event) => {
      if (dropdownScrollDragRef.current) return;
      const target = e.target as Node | null;
      const path = typeof (e as any).composedPath === 'function' ? ((e as any).composedPath() as EventTarget[]) : [];
      const insideView =
        viewMenuRef.current &&
        ((target && viewMenuRef.current.contains(target)) || path.includes(viewMenuRef.current));
      const insideSort =
        sortMenuRef.current &&
        ((target && sortMenuRef.current.contains(target)) || path.includes(sortMenuRef.current));
      if (!insideView) {
        setIsViewMenuOpen(false);
      }
      if (!insideSort) {
        setIsSortMenuOpen(false);
      }
    };
    const handlePointerUpGlobal = () => {
      if (dropdownScrollDragRef.current) {
        setTimeout(() => {
          dropdownScrollDragRef.current = false;
        }, 80);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsViewMenuOpen(false);
        setIsSortMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handleOutside, true);
    window.addEventListener('pointerup', handlePointerUpGlobal, true);
    document.addEventListener('keydown', handleEsc);
    window.addEventListener('resize', updatePlacements);
    window.addEventListener('scroll', updatePlacements, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutside, true);
      window.removeEventListener('pointerup', handlePointerUpGlobal, true);
      document.removeEventListener('keydown', handleEsc);
      window.removeEventListener('resize', updatePlacements);
      window.removeEventListener('scroll', updatePlacements, true);
    };
  }, [isViewMenuOpen, isSortMenuOpen, computeExplorerMenuPlacement]);

  const handleSetWinViewMode = useCallback((mode: WindowsViewMode) => {
    setWinViewMode(mode);
    setIsViewMenuOpen(false);
    try { localStorage.setItem(WIN_VIEW_MODE_KEY, mode); } catch {}
  }, []);

  const handleSetSortBy = useCallback((field: ExplorerSortField) => {
    setSortBy(prev => {
      if (prev === field && field !== 'native') {
        setSortDirection(d => {
          const nextDir = d === 'asc' ? 'desc' : 'asc';
          try { localStorage.setItem(WIN_SORT_DIR_KEY, nextDir); } catch {}
          return nextDir;
        });
      }
      try { localStorage.setItem(WIN_SORT_FIELD_KEY, field); } catch {}
      return field;
    });
    setIsSortMenuOpen(false);
  }, []);

  const handleSetSortDirection = useCallback((dir: ExplorerSortDirection) => {
    setSortDirection(dir);
    setIsSortMenuOpen(false);
    try { localStorage.setItem(WIN_SORT_DIR_KEY, dir); } catch {}
  }, []);

  const handleSetGroupBy = useCallback((grp: ExplorerGroupField) => {
    setGroupBy(grp);
    setIsSortMenuOpen(false);
    try { localStorage.setItem(WIN_GROUP_FIELD_KEY, grp); } catch {}
  }, []);

  const toggleDetailsPane = useCallback(() => {
    setShowDetailsPane(prev => {
      const next = !prev;
      try { localStorage.setItem(WIN_DETAILS_PANE_KEY, String(next)); } catch {}
      return next;
    });
    setIsViewMenuOpen(false);
  }, []);

  const togglePreviewPane = useCallback(() => {
    setShowPreviewPane(prev => {
      const next = !prev;
      try { localStorage.setItem(WIN_PREVIEW_PANE_KEY, String(next)); } catch {}
      return next;
    });
    setIsViewMenuOpen(false);
  }, []);

  // Auto-Centrar texto toggle (persistido por preferencia local)
  const [autoCenterEnabled, setAutoCenterEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_CENTER_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const autoCenterRef = useRef<boolean>(autoCenterEnabled);
  autoCenterRef.current = autoCenterEnabled;

  const workbookRef = useRef<WorkbookInstance | null>(null);
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const latestDocRef = useRef<UploadedDocument | null>(null);
  const latestFortuneSheetsRef = useRef<FortuneSheet[] | null>(null);
  const userEditedStyleCoordsRef = useRef<Record<number, Set<string>>>({});
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleAutosaveHandleRef = useRef<number | null>(null);
  const savedResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bgBinarySyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollAtRef = useRef<number>(0);
  const saveSeqRef = useRef<number>(0);
  const editVersionRef = useRef<number>(0);
  const isDirtyRef = useRef<boolean>(false);
  const hasUserEditedDocRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const workbookMountedAtRef = useRef<number>(0);
  const lastSavedStampRef = useRef<string>('');
  const lastSyncedSignatureRef = useRef<string>('');

  const toggleAutoCenter = useCallback(() => {
    setAutoCenterEnabled(prev => {
      const next = !prev;
      autoCenterRef.current = next;
      try {
        localStorage.setItem(AUTO_CENTER_STORAGE_KEY, String(next));
      } catch {}
      return next;
    });
  }, []);

  // Fast folder lookup & recursive tree helpers (infinite nesting depth)
  const folderMap = useMemo(() => {
    const map = new Map<string, DocumentFolder>();
    for (const f of folders) {
      if (f && f.id) map.set(f.id, f);
    }
    return map;
  }, [folders]);

  const getEffectiveParentId = useCallback((f: DocumentFolder): string | null => {
    if (!f.parentFolderId || f.parentFolderId === f.id) return null;
    return folderMap.has(f.parentFolderId) ? f.parentFolderId : null;
  }, [folderMap]);

  const activeFolder = useMemo(() => {
    if (!activeFolderId) return null;
    return folderMap.get(activeFolderId) || null;
  }, [folderMap, activeFolderId]);

  const breadcrumbTrail = useMemo(() => {
    const trail: DocumentFolder[] = [];
    const visited = new Set<string>();
    let currId: string | null = activeFolderId;
    while (currId && !visited.has(currId)) {
      const f = folderMap.get(currId);
      if (!f) break;
      visited.add(currId);
      trail.unshift(f);
      currId = getEffectiveParentId(f);
    }
    return trail;
  }, [activeFolderId, folderMap, getEffectiveParentId]);

  const getDescendantFolderIds = useCallback((rootId: string): Set<string> => {
    const result = new Set<string>([rootId]);
    const queue: string[] = [rootId];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const f of folders) {
        if (getEffectiveParentId(f) === curr && !result.has(f.id)) {
          result.add(f.id);
          queue.push(f.id);
        }
      }
    }
    return result;
  }, [folders, getEffectiveParentId]);

  const childFolders = useMemo(() => {
    const targetParent = activeFolderId || null;
    return folders.filter(f => getEffectiveParentId(f) === targetParent);
  }, [folders, activeFolderId, getEffectiveParentId]);

  const flattenedFolderOptions = useMemo(() => {
    const list: { folder: DocumentFolder; depth: number; label: string }[] = [];
    const visited = new Set<string>();
    const walk = (parentId: string | null, depth: number) => {
      const children = folders.filter(f => getEffectiveParentId(f) === parentId);
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        const prefix = depth > 0 ? `${'— '.repeat(depth)}📁 ` : '📁 ';
        list.push({ folder: child, depth, label: `${prefix}${child.name}` });
        walk(child.id, depth + 1);
      }
    };
    walk(null, 0);
    for (const f of folders) {
      if (!visited.has(f.id)) {
        list.push({ folder: f, depth: 0, label: `📁 ${f.name}` });
      }
    }
    return list;
  }, [folders, getEffectiveParentId]);

  const openNewFolderModal = useCallback((parentId: string | null) => {
    setNewFolderParentId(parentId);
    setNewFolderNameInput('');
    setNewFolderDesc('');
    setNewFolderColor('amber');
    setIsNewFolderModalOpen(true);
  }, []);

  const currentFolderDocuments = useMemo(() => {
    if (activeFolderId) {
      return documents.filter(d => d.folderId === activeFolderId);
    }
    return documents.filter(d => !d.folderId);
  }, [documents, activeFolderId]);

  const foldersCountByParent = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of folders) {
      const pId = getEffectiveParentId(f);
      if (pId) {
        map.set(pId, (map.get(pId) || 0) + 1);
      }
    }
    return map;
  }, [folders, getEffectiveParentId]);

  const docsByFolderId = useMemo(() => {
    const map = new Map<string, UploadedDocument[]>();
    for (const d of documents) {
      if (!d?.folderId) continue;
      const list = map.get(d.folderId) || [];
      list.push(d);
      map.set(d.folderId, list);
    }
    return map;
  }, [documents]);

  const unifiedExplorerEntries = useMemo(
    () => buildUnifiedExplorerEntries(childFolders, currentFolderDocuments, foldersCountByParent, docsByFolderId),
    [childFolders, currentFolderDocuments, foldersCountByParent, docsByFolderId]
  );

  const sortedExplorerEntries = useMemo(
    () => sortExplorerEntries(unifiedExplorerEntries, sortBy, sortDirection),
    [unifiedExplorerEntries, sortBy, sortDirection]
  );

  const groupedExplorerEntries = useMemo(
    () => groupExplorerEntries(sortedExplorerEntries, groupBy),
    [sortedExplorerEntries, groupBy]
  );

  const selectedExplorerEntry = useMemo<ExplorerEntry | null>(() => {
    if (!selectedExplorerKey) return sortedExplorerEntries[0] || null;
    return sortedExplorerEntries.find(e => `${e.kind}:${e.id}` === selectedExplorerKey) || sortedExplorerEntries[0] || null;
  }, [sortedExplorerEntries, selectedExplorerKey]);

  useEffect(() => {
    if (!selectedExplorerEntry) {
      setMetaCategoryInput('');
      setMetaStatusInput('');
      setMetaTagsInput('');
      setMetaTitleInput('');
      return;
    }
    setMetaCategoryInput(selectedExplorerEntry.category || '');
    setMetaStatusInput(selectedExplorerEntry.status || '');
    setMetaTagsInput((selectedExplorerEntry.tags || []).join(', '));
    setMetaTitleInput(selectedExplorerEntry.title || '');
  }, [selectedExplorerEntry?.kind, selectedExplorerEntry?.id]);

  const storeDoc = useMemo(() => {
    if (!currentFolderDocuments || currentFolderDocuments.length === 0) return null;
    if (activeDocId) {
      const found = currentFolderDocuments.find(d => d.id === activeDocId);
      if (found) return found;
    }
    return currentFolderDocuments[0];
  }, [currentFolderDocuments, activeDocId]);

  // Persistencia PostgreSQL verificada (metadatos/hojas + binario .xlsx vía multipart FormData sin Base64 inflado)
  const persistDocSnapshotToDb = useCallback(async (docSnapshot: UploadedDocument, options?: { syncBinaryNow?: boolean }) => {
    if (!onUpdateDocument || !isMountedRef.current) return;
    const seq = ++saveSeqRef.current;
    const capturedEditVersion = editVersionRef.current;
    if (savedResetTimerRef.current) {
      clearTimeout(savedResetTimerRef.current);
      savedResetTimerRef.current = null;
    }
    if (bgBinarySyncTimerRef.current) {
      clearTimeout(bgBinarySyncTimerRef.current);
      bgBinarySyncTimerRef.current = null;
    }
    notifySaveStatus('saving');

    const uploadBinaryForm = async (targetDoc: UploadedDocument): Promise<{ saved: boolean; byte_size: number; updated_at?: string; storedFileId?: string; base64: string }> => {
      const buf = await rebuildWorkbookBufferFromDoc(targetDoc);
      if (!buf || buf.byteLength <= 0) {
        throw new Error('El libro Excel reconstruido resultó vacío (0 bytes)');
      }
      const xlsxName = targetDoc.name.toLowerCase().endsWith('.xlsx')
        ? targetDoc.name
        : `${targetDoc.name.replace(/\.[a-z0-9]+$/i, '')}.xlsx`;
      const blob = new Blob([buf], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });
      const formData = new FormData();
      formData.append('file', blob, xlsxName);
      formData.append('name', xlsxName);
      formData.append('mimeType', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      const binRes = await fetch(`/api/uploaded-documents/${encodeURIComponent(targetDoc.id)}/binary`, {
        method: 'POST',
        body: formData
      });
      const binJson = await binRes.json().catch(() => null);
      if (!binRes.ok || binJson?.saved !== true || !(Number(binJson?.byte_size) > 0)) {
        throw new Error(binJson?.error || 'PostgreSQL no confirmó el guardado binario (.xlsx)');
      }
      return {
        saved: true,
        byte_size: Number(binJson.byte_size),
        updated_at: binJson.updated_at,
        storedFileId: binJson.storedFileId,
        base64: arrayBufferToBase64DataUrl(buf)
      };
    };

    try {
      const isSpreadsheet = getDocVisualType(docSnapshot) === 'spreadsheet';
      const syncBinaryNow = Boolean(options?.syncBinaryNow && isSpreadsheet);
      const updatedStamp = new Date().toISOString();
      const docToSave: UploadedDocument = {
        ...docSnapshot,
        masterRawBase64: docSnapshot.masterRawBase64 || docSnapshot.rawBase64,
        sheetsModifiedAfterRaw: isSpreadsheet ? !syncBinaryNow : docSnapshot.sheetsModifiedAfterRaw,
        updatedAt: updatedStamp
      };
      lastSavedStampRef.current = `${docToSave.id}:${updatedStamp}`;
      lastSyncedSignatureRef.current = computeSheetsContentSignature(docToSave.sheets);

      const tryUpdateOnce = async () => {
        const updatePromise = Promise.resolve(
          onUpdateDocument(docToSave, {
            silent: true,
            omitRawBase64: isSpreadsheet,
            skipGlobalSyncBadge: true
          })
        );
        const timeoutPromise = new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 18000);
        });
        return (await Promise.race([updatePromise, timeoutPromise])) === true;
      };

      let confirmedOk = await tryUpdateOnce();
      if (!confirmedOk && isMountedRef.current && saveSeqRef.current === seq) {
        await new Promise((resolve) => setTimeout(resolve, 450));
        if (isMountedRef.current && saveSeqRef.current === seq) {
          confirmedOk = await tryUpdateOnce();
        }
      }

      if (confirmedOk && syncBinaryNow) {
        const binResult = await uploadBinaryForm(docToSave);
        docToSave.sizeBytes = binResult.byte_size;
        docToSave.sheetsModifiedAfterRaw = false;
        docToSave.rawBase64 = binResult.base64;
        if (binResult.storedFileId) docToSave.storedFileId = binResult.storedFileId;
        if (binResult.updated_at) docToSave.updatedAt = binResult.updated_at;
        invalidateCachedDocumentBinary(docToSave.id);
      }

      if (!isMountedRef.current) return;
      if (latestDocRef.current && latestDocRef.current.id !== docToSave.id) {
        return;
      }

      if (confirmedOk) {
        lastSyncedSignatureRef.current = computeSheetsContentSignature(docToSave.sheets);

        const hasNewerUnflushedEdit = editVersionRef.current !== capturedEditVersion;
        if (hasNewerUnflushedEdit) {
          if (!autosaveTimerRef.current && latestDocRef.current && latestDocRef.current.id === docToSave.id) {
            void persistDocSnapshotToDb(latestDocRef.current);
          }
          return;
        }

        if (saveSeqRef.current === seq) {
          isDirtyRef.current = false;
          hasUserEditedDocRef.current = false;
          latestDocRef.current = docToSave;
          notifySaveStatus('saved');
          savedResetTimerRef.current = setTimeout(() => {
            if (!isMountedRef.current) return;
            if (saveSeqRef.current === seq && !isDirtyRef.current) {
              notifySaveStatus('idle');
            }
          }, SAVED_DISPLAY_DURATION_MS);

          if (isSpreadsheet && !syncBinaryNow) {
            const targetId = docToSave.id;
            const targetSig = lastSyncedSignatureRef.current;
            bgBinarySyncTimerRef.current = setTimeout(() => {
              void (async () => {
                if (!isMountedRef.current || isDirtyRef.current || latestDocRef.current?.id !== targetId) return;
                if ((Date.now() - lastScrollAtRef.current) < SCROLL_IDLE_COOLDOWN_MS) return;
                try {
                  if (computeSheetsContentSignature(latestDocRef.current?.sheets) !== targetSig) return;
                  const binResult = await uploadBinaryForm(docToSave);
                  if (!isMountedRef.current || latestDocRef.current?.id !== targetId) return;
                  invalidateCachedDocumentBinary(targetId);
                  const syncedMeta: UploadedDocument = {
                    ...docToSave,
                    rawBase64: binResult.base64,
                    sizeBytes: binResult.byte_size,
                    sheetsModifiedAfterRaw: false,
                    ...(binResult.storedFileId ? { storedFileId: binResult.storedFileId } : {}),
                    updatedAt: binResult.updated_at || new Date().toISOString()
                  };
                  lastSavedStampRef.current = `${syncedMeta.id}:${syncedMeta.updatedAt}`;
                  latestDocRef.current = syncedMeta;
                } catch (bgErr: any) {
                  console.warn('Error sincronizando binario .xlsx en segundo plano:', bgErr?.message || bgErr);
                }
              })();
            }, 2200);
          }
        }
      } else if (saveSeqRef.current === seq) {
        notifySaveStatus('error');
        notify('❌ No se pudo confirmar el guardado en PostgreSQL. Tus cambios locales siguen pendientes.');
      }
    } catch (err: any) {
      console.error('Error guardando cambios en PostgreSQL:', err);
      if (isMountedRef.current && saveSeqRef.current === seq && latestDocRef.current?.id === docSnapshot.id) {
        notifySaveStatus('error');
        notify(`❌ Error al guardar en PostgreSQL: ${err?.message || 'Error de conexión'}`);
      }
    }
  }, [onUpdateDocument, notifySaveStatus, notify]);

  const captureLiveWorkbookSnapshot = useCallback((commitActiveCell: boolean): UploadedDocument | null => {
    const baseDoc = latestDocRef.current;
    if (!baseDoc) return null;
    if (!hasUserEditedDocRef.current && !isDirtyRef.current) {
      return null;
    }

    if (commitActiveCell && editorContainerRef.current) {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && editorContainerRef.current.contains(activeEl) && typeof activeEl.blur === 'function') {
        try {
          activeEl.blur();
        } catch {}
      }
    }

    if (getDocVisualType(baseDoc) === 'spreadsheet' && workbookRef.current) {
      try {
        const liveSheets = workbookRef.current.getAllSheets();
        if (Array.isArray(liveSheets) && liveSheets.length > 0) {
          latestFortuneSheetsRef.current = liveSheets;
          const mappedSheets = fortuneSheetsToUploadedSheets(
            liveSheets,
            baseDoc.sheets,
            userEditedStyleCoordsRef.current
          );
          const nextSig = computeSheetsContentSignature(mappedSheets);
          if (nextSig !== lastSyncedSignatureRef.current) {
            const snapshotDoc: UploadedDocument = {
              ...baseDoc,
              sheets: mappedSheets,
              masterRawBase64: baseDoc.masterRawBase64 || baseDoc.rawBase64,
              totalRows: mappedSheets.reduce((acc, s) => acc + (s.rows?.length || 0), 0),
              totalColumns: Math.max(...mappedSheets.map(s => s.headers?.length || 0), 1),
              sheetsModifiedAfterRaw: true,
              updatedAt: new Date().toISOString()
            };
            latestDocRef.current = snapshotDoc;
            isDirtyRef.current = true;
            return snapshotDoc;
          } else {
            isDirtyRef.current = false;
            hasUserEditedDocRef.current = false;
            if (saveStatusRef.current === 'saving') {
              notifySaveStatus('idle');
            }
            return null;
          }
        }
      } catch {}
    }

    return isDirtyRef.current ? baseDoc : null;
  }, [notifySaveStatus]);

  const flushPendingAutosave = useCallback(async (syncBinaryNow = false): Promise<UploadedDocument | null> => {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    if (idleAutosaveHandleRef.current !== null && typeof (window as any).cancelIdleCallback === 'function') {
      try { (window as any).cancelIdleCallback(idleAutosaveHandleRef.current); } catch {}
      idleAutosaveHandleRef.current = null;
    }
    if (syncBinaryNow && editorContainerRef.current) {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && editorContainerRef.current.contains(activeEl) && typeof activeEl.blur === 'function') {
        try {
          activeEl.blur();
          await new Promise<void>((resolve) => setTimeout(resolve, 60));
        } catch {}
      }
    }
    const liveSnap = captureLiveWorkbookSnapshot(true);
    const snap = liveSnap || latestDocRef.current;
    if (snap && (isDirtyRef.current || (syncBinaryNow && snap.sheetsModifiedAfterRaw)) && onUpdateDocument) {
      await persistDocSnapshotToDb(snap, { syncBinaryNow });
      return latestDocRef.current;
    }
    return snap;
  }, [onUpdateDocument, persistDocSnapshotToDb, captureLiveWorkbookSnapshot]);

  const handleCloseViewerModal = useCallback(async () => {
    if (isDirtyRef.current || autosaveTimerRef.current) {
      await flushPendingAutosave();
    }
    setIsFullscreen(false);
    setIsViewerModalOpen(false);
  }, [flushPendingAutosave]);

  const flushOnLeaveKeepalive = useCallback(() => {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    if (idleAutosaveHandleRef.current !== null && typeof (window as any).cancelIdleCallback === 'function') {
      try { (window as any).cancelIdleCallback(idleAutosaveHandleRef.current); } catch {}
      idleAutosaveHandleRef.current = null;
    }
    const snap = captureLiveWorkbookSnapshot(true);
    if (snap && isDirtyRef.current) {
      isDirtyRef.current = false;
      hasUserEditedDocRef.current = false;
      flushUploadedDocumentKeepalive(snap, {
        omitRawBase64: getDocVisualType(snap) === 'spreadsheet'
      });
    }
  }, [captureLiveWorkbookSnapshot, flushUploadedDocumentKeepalive]);

  // Persistencia absoluta al cerrar la app, cambiar de pestaña del navegador, ocultar o desmontar el componente
  useEffect(() => {
    isMountedRef.current = true;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushOnLeaveKeepalive();
      }
    };
    const handlePageExit = () => {
      flushOnLeaveKeepalive();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageExit);
    window.addEventListener('beforeunload', handlePageExit);

    return () => {
      isMountedRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageExit);
      window.removeEventListener('beforeunload', handlePageExit);
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
      if (savedResetTimerRef.current) clearTimeout(savedResetTimerRef.current);
      if (bgBinarySyncTimerRef.current) clearTimeout(bgBinarySyncTimerRef.current);
      flushOnLeaveKeepalive();
    };
  }, [flushOnLeaveKeepalive]);

  // Al cambiar entre módulos (manteniendo montado en DOM): guardar cambios pendientes al salir y recalcular layout al volver
  useEffect(() => {
    if (selectedTab !== 'hojas_vida') {
      if (isDirtyRef.current || autosaveTimerRef.current) {
        void flushPendingAutosave();
      }
    } else {
      requestAnimationFrame(() => {
        window.dispatchEvent(new Event('resize'));
      });
    }
  }, [selectedTab, flushPendingAutosave]);

  // Track passive scroll timestamps inside FortuneSheet container so autosave never pauses scrolling
  useEffect(() => {
    const el = editorContainerRef.current;
    if (!el) return;
    const markScrolling = () => {
      lastScrollAtRef.current = Date.now();
    };
    el.addEventListener('scroll', markScrolling, { passive: true, capture: true });
    el.addEventListener('wheel', markScrolling, { passive: true, capture: true });
    return () => {
      el.removeEventListener('scroll', markScrolling, true);
      el.removeEventListener('wheel', markScrolling, true);
    };
  }, [workbookSessionKey]);

  // Synchronize storeDoc -> FortuneSheet seed ONLY when switching documents, hydrating deferred content, or receiving a true remote change
  useEffect(() => {
    if (!storeDoc) {
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      if (savedResetTimerRef.current) {
        clearTimeout(savedResetTimerRef.current);
        savedResetTimerRef.current = null;
      }
      if (bgBinarySyncTimerRef.current) {
        clearTimeout(bgBinarySyncTimerRef.current);
        bgBinarySyncTimerRef.current = null;
      }
      isDirtyRef.current = false;
      hasUserEditedDocRef.current = false;
      lastSyncedSignatureRef.current = '';
      latestDocRef.current = null;
      latestFortuneSheetsRef.current = null;
      setDraftDoc(null);
      setIsHydratingDoc(false);
      setWorkbookSessionKey('');
      setWorkbookSeedSheets([]);
      notifySaveStatus('idle');
      return;
    }

    const docNeedsHydration = (d: UploadedDocument): boolean => {
      const vType = getDocVisualType(d);
      if (vType === 'spreadsheet') {
        if (d.isDeferredPayload) return true;
        return Array.isArray(d.sheets) && d.sheets.some(s => Boolean(s?.isDeferred));
      }
      // Binary documents (PDF, video, audio, images, Word, text, etc.) stream directly via /api/files/:id/content without Base64 JSON waits
      return !d.id && Boolean(d.hasRawBinary && !d.rawBase64);
    };

    const prevId = latestDocRef.current?.id;
    const isSwitchingDoc = prevId !== storeDoc.id;

    if (isSwitchingDoc) {
      // Flush any unsaved edits from previous doc before switching cleanly
      if (prevId && isDirtyRef.current && latestDocRef.current && onUpdateDocument) {
        if (autosaveTimerRef.current) {
          clearTimeout(autosaveTimerRef.current);
          autosaveTimerRef.current = null;
        }
        const prevDocToFlush = latestDocRef.current;
        void onUpdateDocument(
          { ...prevDocToFlush, updatedAt: new Date().toISOString() },
          { silent: true, omitRawBase64: getDocVisualType(prevDocToFlush) === 'spreadsheet', skipGlobalSyncBadge: true }
        );
      }
      if (savedResetTimerRef.current) {
        clearTimeout(savedResetTimerRef.current);
        savedResetTimerRef.current = null;
      }
      isDirtyRef.current = false;
      hasUserEditedDocRef.current = false;
      userEditedStyleCoordsRef.current = {};
      setSheetZoom(1);
      if (storeDoc.rawBase64 && storeDoc.id && !getCachedDocumentBinary(storeDoc.id, storeDoc.updatedAt)) {
        try {
          setCachedDocumentBinary(
            storeDoc.id,
            base64ToArrayBufferSafe(storeDoc.rawBase64),
            storeDoc.mimeType || inferMimeFromFile(storeDoc.name),
            storeDoc.updatedAt
          );
        } catch {}
      }
      latestDocRef.current = storeDoc;
      setDraftDoc(storeDoc);
      notifySaveStatus('idle');

      if (docNeedsHydration(storeDoc)) {
        lastSyncedSignatureRef.current = '';
        latestFortuneSheetsRef.current = null;
        setWorkbookSeedSheets([]);
        setWorkbookSessionKey('');
        setIsHydratingDoc(true);
        const targetDocId = storeDoc.id;
        void ensureUploadedDocumentLoaded(targetDocId).finally(() => {
          if (isMountedRef.current && latestDocRef.current?.id === targetDocId) {
            setIsHydratingDoc(false);
          }
        });
        return;
      }

      setIsHydratingDoc(false);
      lastSyncedSignatureRef.current = computeSheetsContentSignature(storeDoc.sheets);
      if (getDocVisualType(storeDoc) === 'spreadsheet') {
        const converted = uploadedDocToFortuneSheets(storeDoc);
        latestFortuneSheetsRef.current = converted;
        workbookMountedAtRef.current = Date.now();
        setWorkbookSeedSheets(converted);
        setWorkbookSessionKey(`${storeDoc.id}-${Date.now()}`);
      } else {
        latestFortuneSheetsRef.current = null;
        workbookMountedAtRef.current = 0;
        setWorkbookSeedSheets([]);
        setWorkbookSessionKey(storeDoc.id);
      }
      return;
    }

    // Hydration finished for currently active document
    if (docNeedsHydration(storeDoc)) {
      if (!isHydratingDoc) {
        setIsHydratingDoc(true);
        const targetDocId = storeDoc.id;
        void ensureUploadedDocumentLoaded(targetDocId).finally(() => {
          if (isMountedRef.current && latestDocRef.current?.id === targetDocId) {
            setIsHydratingDoc(false);
          }
        });
      }
      return;
    }

    const incomingSig = computeSheetsContentSignature(storeDoc.sheets);
    const awaitingInitialMount = getDocVisualType(storeDoc) === 'spreadsheet' && !workbookSessionKey;
    if (awaitingInitialMount) {
      setIsHydratingDoc(false);
      lastSyncedSignatureRef.current = incomingSig;
      latestDocRef.current = storeDoc;
      setDraftDoc(storeDoc);
      const converted = uploadedDocToFortuneSheets(storeDoc);
      latestFortuneSheetsRef.current = converted;
      workbookMountedAtRef.current = Date.now();
      setWorkbookSeedSheets(converted);
      setWorkbookSessionKey(`${storeDoc.id}-${Date.now()}`);
      return;
    }

    // Same document updated in store: NEVER remount Workbook while actively mounted on the same document (eliminates 100% of editor flicker/scroll jumps)
    lastSyncedSignatureRef.current = incomingSig;
    setIsHydratingDoc(false);
    if (!isDirtyRef.current && storeDoc !== latestDocRef.current) {
      latestDocRef.current = storeDoc;
      if (getDocVisualType(storeDoc) !== 'spreadsheet') {
        setDraftDoc(storeDoc);
      }
    }
  }, [storeDoc, onUpdateDocument, persistDocSnapshotToDb, ensureUploadedDocumentLoaded, isHydratingDoc, workbookSessionKey, notifySaveStatus]);

  const currentDoc = draftDoc || storeDoc;
  const currentVisualType = useMemo(
    () => (currentDoc ? getDocVisualType(currentDoc) : 'spreadsheet'),
    [currentDoc]
  );

  // Decode Word (.docx/.doc via docx-preview), SVG, Text, Presentations, Archives & Binary inline previews inside modal
  useEffect(() => {
    let cancelled = false;
    setDocxHtml('');
    setDocxRenderedOk(false);
    setStructuredPreviewSections([]);
    setSvgSanitizedHtml('');
    setTextPreviewContent('');
    setIsDecodingPreview(false);
    setMissingBinaryError(null);
    setMediaZoom(1);
    setMediaRotation(0);

    if (docxBodyRef.current) docxBodyRef.current.innerHTML = '';
    if (docxStyleRef.current) docxStyleRef.current.innerHTML = '';

    if (!currentDoc || currentVisualType === 'spreadsheet' || currentVisualType === 'pdf' || currentVisualType === 'video' || currentVisualType === 'audio') {
      return;
    }

    const ext = (currentDoc.originalExtension || currentDoc.name.split('.').pop() || '').toLowerCase();

    const loadArrayBuffer = async (): Promise<ArrayBuffer | null> => {
      const res = await loadDocumentBinaryDetailed(currentDoc);
      if (res.status === 'missing') {
        if (!cancelled) setMissingBinaryError('Archivo no encontrado en el servidor');
        return null;
      }
      if (res.status === 'error') {
        if (!cancelled) setMissingBinaryError(res.message || 'No se pudo cargar el archivo desde el servidor.');
        return null;
      }
      return res.data.buffer.slice(0);
    };

    if (currentVisualType === 'word') {
      if (!isViewerModalOpen) return;
      setIsDecodingPreview(true);
      void (async () => {
        try {
          const buffer = await loadArrayBuffer();
          if (cancelled || !buffer) {
            if (!cancelled) setIsDecodingPreview(false);
            return;
          }

          if (ext === 'doc' && currentDoc.mimeType !== 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
            // Legacy binary Word (.doc 97-2003): extract readable text runs directly inside viewer
            const rawBytes = new Uint8Array(buffer);
            const latin = new TextDecoder('latin1').decode(rawBytes);
            const chunks = (latin.match(/[A-Za-z0-9ÁÉÍÓÚáéíóúÑñÜü.,;:'"()\/\-–—\s]{16,}/g) || [])
              .map(s => s.replace(/\s+/g, ' ').trim())
              .filter(s => s.length >= 12 && /[a-zA-Záéíóúñ]{3,}/.test(s) && !/^Root Entry|WordDocument|CompObj|SummaryInformation/i.test(s));
            const unique = Array.from(new Set(chunks)).slice(0, 120);
            setStructuredPreviewSections(
              unique.length > 0
                ? unique.map((line, i) => ({ title: `Párrafo / Fragmento ${i + 1}`, body: line }))
                : [{ title: 'Documento Word (.doc)', body: 'Contenido binario conservado íntegramente en PostgreSQL.' }]
            );
            setIsDecodingPreview(false);
            return;
          }

          if (docxBodyRef.current) {
            try {
              await renderDocxAsync(buffer, docxBodyRef.current, docxStyleRef.current || undefined, {
                className: 'docx',
                inWrapper: true,
                ignoreWidth: false,
                ignoreHeight: false,
                ignoreFonts: false,
                breakPages: true,
                useBase64URL: true,
                experimental: true,
                renderHeaders: true,
                renderFooters: true,
                renderFootnotes: true,
                renderEndnotes: true,
                renderAltChunks: false
              });
              if (!cancelled) {
                setDocxRenderedOk(true);
                setIsDecodingPreview(false);
              }
              return;
            } catch {
              // Fallback to mammoth if DOCX XML is non-standard
            }
          }

          try {
            const mammothMod = await import('mammoth');
            const res = await mammothMod.default.convertToHtml({ arrayBuffer: buffer });
            if (!cancelled) {
              setDocxHtml(DOMPurify.sanitize(res.value || ''));
            }
          } catch {}
          if (!cancelled) setIsDecodingPreview(false);
        } catch {
          if (!cancelled) setIsDecodingPreview(false);
        }
      })();
    } else if (currentVisualType === 'svg') {
      void (async () => {
        try {
          const buffer = await loadArrayBuffer();
          if (cancelled || !buffer) return;
          const decoded = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
          setSvgSanitizedHtml(
            DOMPurify.sanitize(decoded, { USE_PROFILES: { svg: true, svgFilters: true } })
          );
        } catch {
          if (!cancelled) setSvgSanitizedHtml('');
        }
      })();
    } else if (currentVisualType === 'text') {
      setIsDecodingPreview(true);
      void (async () => {
        try {
          const buffer = await loadArrayBuffer();
          if (cancelled || !buffer) {
            if (!cancelled) setIsDecodingPreview(false);
            return;
          }
          const decoded = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
          if (ext === 'json' || (currentDoc.mimeType || '').includes('json')) {
            try {
              setTextPreviewContent(JSON.stringify(JSON.parse(decoded), null, 2));
            } catch {
              setTextPreviewContent(decoded);
            }
          } else {
            setTextPreviewContent(decoded);
          }
        } catch {
          if (!cancelled) setTextPreviewContent('');
        } finally {
          if (!cancelled) setIsDecodingPreview(false);
        }
      })();
    } else if (currentVisualType === 'other') {
      setIsDecodingPreview(true);
      void (async () => {
        try {
          const buffer = await loadArrayBuffer();
          if (cancelled || !buffer) {
            if (!cancelled) setIsDecodingPreview(false);
            return;
          }

          if (ext === 'pptx' || ext === 'ppsx') {
            const zip = await JSZip.loadAsync(buffer);
            const slidePaths = Object.keys(zip.files)
              .filter(p => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
              .sort((a, b) => Number(/\d+/.exec(a)?.[0] || 0) - Number(/\d+/.exec(b)?.[0] || 0));
            const sections: Array<{ title: string; body: string }> = [];
            for (const sp of slidePaths) {
              const xml = await zip.files[sp].async('string');
              const runs = (xml.match(/<a:t>([\s\S]*?)<\/a:t>/g) || []).map(t =>
                t.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
              );
              const slideNum = /\d+/.exec(sp)?.[0] || String(sections.length + 1);
              sections.push({
                title: `Diapositiva ${slideNum}`,
                body: runs.join(' ').replace(/\s+/g, ' ').trim() || '(Sin texto visible)'
              });
            }
            if (!cancelled) setStructuredPreviewSections(sections);
          } else if (ext === 'odt' || ext === 'odp' || ext === 'ods') {
            const zip = await JSZip.loadAsync(buffer);
            const contentFile = zip.file('content.xml');
            if (contentFile) {
              const xml = await contentFile.async('string');
              const lines = (xml.match(/<text:p\b[^>]*>([\s\S]*?)<\/text:p>/g) || [])
                .map(p => p.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
                .filter(Boolean);
              if (!cancelled) {
                setStructuredPreviewSections([
                  { title: 'Contenido del Documento OpenDocument', body: lines.join('\n') || '(Documento vacío)' }
                ]);
              }
            }
          } else if (ext === 'zip' || ext === 'rar' || (currentDoc.mimeType || '').includes('zip')) {
            try {
              const zip = await JSZip.loadAsync(buffer);
              const entries = Object.values(zip.files).slice(0, 150).map(f => ({
                title: f.dir ? `Carpeta: ${f.name}` : f.name,
                body: f.dir ? 'Directorio comprimido' : 'Archivo empaquetado listo dentro del contenedor'
              }));
              if (!cancelled) setStructuredPreviewSections(entries);
            } catch {
              if (!cancelled) {
                setStructuredPreviewSections([
                  { title: currentDoc.name, body: `Archivo comprimido (${formatFileSize(currentDoc.sizeBytes)}) respaldado en PostgreSQL.` }
                ]);
              }
            }
          } else if (ext === 'rtf') {
            const rawText = new TextDecoder('latin1').decode(new Uint8Array(buffer));
            const stripped = rawText
              .replace(/\\par[d]?/g, '\n')
              .replace(/\{\\\*?[^{}]*\}/g, '')
              .replace(/\\[a-zA-Z]+-?\d*\s?/g, '')
              .replace(/[{}]/g, '')
              .trim();
            if (!cancelled) {
              setStructuredPreviewSections([{ title: 'Documento RTF', body: stripped || '(Sin texto legible)' }]);
            }
          } else {
            const bytes = new Uint8Array(buffer);
            const sample = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 24000));
            const printable = sample.replace(/[^\x20-\x7E\n\r\táéíóúÁÉÍÓÚñÑ]/g, '').trim();
            const readableChunks = (printable.match(/[A-Za-z0-9ÁÉÍÓÚáéíóúÑñ.,;:/_\-\s]{10,}/g) || [])
              .map(s => s.replace(/\s+/g, ' ').trim())
              .slice(0, 40);
            if (!cancelled) {
              setStructuredPreviewSections([
                {
                  title: `Vista Interna del Archivo (.${ext || 'bin'})`,
                  body: readableChunks.length > 0
                    ? readableChunks.join('\n')
                    : `Archivo binario (${formatFileSize(currentDoc.sizeBytes)}) íntegro y verificado en PostgreSQL.`
                }
              ]);
            }
          }
        } catch {
          if (!cancelled) {
            setStructuredPreviewSections([
              { title: currentDoc.name, body: `Archivo (${formatFileSize(currentDoc.sizeBytes)}) conservado en PostgreSQL.` }
            ]);
          }
        } finally {
          if (!cancelled) setIsDecodingPreview(false);
        }
      })();
    }

    return () => {
      cancelled = true;
    };
  }, [currentDoc, currentVisualType, isViewerModalOpen]);

  // ObjectURL backed by shared ArrayBuffer Map cache for instantaneous media opens (always revoked on cleanup)
  const [mediaPreviewState, setMediaPreviewState] = useState<{
    docId: string;
    updatedAt?: string;
    url: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let createdUrl: string | null = null;

    if (
      !currentDoc ||
      (currentVisualType !== 'image' &&
        currentVisualType !== 'video' &&
        currentVisualType !== 'audio')
    ) {
      setMediaPreviewState(null);
      return;
    }

    setMissingBinaryError(null);
    const syncCached = getCachedDocumentBinary(currentDoc.id, currentDoc.updatedAt);
    if (syncCached) {
      const mime = syncCached.mimeType || currentDoc.mimeType || inferMimeFromFile(currentDoc.name);
      createdUrl = URL.createObjectURL(new Blob([syncCached.buffer], { type: mime }));
      setMediaPreviewState({ docId: currentDoc.id, updatedAt: currentDoc.updatedAt, url: createdUrl });
      return () => {
        if (createdUrl) URL.revokeObjectURL(createdUrl);
      };
    }

    void (async () => {
      const loadRes = await loadDocumentBinaryDetailed(currentDoc);
      if (cancelled) return;
      if (loadRes.status === 'missing') {
        setMediaPreviewState(null);
        setMissingBinaryError('Archivo no encontrado en el servidor');
        return;
      }
      if (loadRes.status === 'error') {
        setMediaPreviewState(null);
        setMissingBinaryError(loadRes.message || 'No se pudo cargar el archivo.');
        return;
      }
      const mime = loadRes.data.mimeType || currentDoc.mimeType || inferMimeFromFile(currentDoc.name);
      createdUrl = URL.createObjectURL(new Blob([loadRes.data.buffer], { type: mime }));
      if (!cancelled) {
        setMediaPreviewState({ docId: currentDoc.id, updatedAt: currentDoc.updatedAt, url: createdUrl });
      } else {
        URL.revokeObjectURL(createdUrl);
        createdUrl = null;
      }
    })();

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [currentDoc?.id, currentDoc?.storedFileId, currentDoc?.updatedAt, currentDoc?.rawBase64, currentDoc?.name, currentDoc?.mimeType, currentVisualType]);

  const previewBlobUrl =
    currentDoc &&
    mediaPreviewState &&
    mediaPreviewState.docId === currentDoc.id &&
    mediaPreviewState.updatedAt === currentDoc.updatedAt
      ? mediaPreviewState.url
      : null;

  const inlineDocumentViewUrl = useMemo(() => {
    if (!currentDoc?.id) return null;
    const targetId = currentDoc.storedFileId || currentDoc.id;
    const versionSuffix = currentDoc.updatedAt ? `?v=${encodeURIComponent(currentDoc.updatedAt)}` : '';
    return `/api/files/${encodeURIComponent(targetId)}/view${versionSuffix}`;
  }, [currentDoc?.id, currentDoc?.storedFileId, currentDoc?.updatedAt]);

  const handleReplaceMissingBinary = useCallback(async (file: File) => {
    if (!currentDoc?.id || !file) return;
    setIsReplacingBinary(true);
    try {
      const ext = (file.name.split('.').pop() || currentDoc.originalExtension || '').toLowerCase();
      const mimeType = file.type || inferMimeFromFile(file.name) || currentDoc.mimeType || 'application/octet-stream';
      const targetEndpointId = currentDoc.storedFileId || currentDoc.id;

      const formData = new FormData();
      formData.append('file', file, file.name);
      formData.append('name', file.name || currentDoc.name);
      formData.append('mimeType', mimeType);
      formData.append('originalExtension', ext);

      const res = await fetch(`/api/files/${encodeURIComponent(targetEndpointId)}/replace`, {
        method: 'PUT',
        body: formData
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || payload?.saved !== true || !(Number(payload?.byte_size) > 0) || !payload?.document) {
        throw new Error(payload?.error || 'Error reemplazando el archivo en PostgreSQL');
      }

      invalidateCachedDocumentBinary(currentDoc.id);
      if (currentDoc.storedFileId) {
        invalidateCachedDocumentBinary(currentDoc.storedFileId);
      }

      const updatedDoc: UploadedDocument = {
        ...currentDoc,
        ...payload.document,
        storedFileId: payload.storedFileId || payload.document.storedFileId,
        rawBase64: undefined,
        masterRawBase64: undefined,
        hasRawBinary: true,
        updatedAt: payload.updated_at || payload.document.updatedAt || new Date().toISOString()
      };

      const reloaded = await loadDocumentBinaryDetailed(updatedDoc, { forceRefresh: true });
      if (reloaded.status !== 'ok') {
        throw new Error('Archivo reemplazado en PostgreSQL, pero falló la verificación de recarga inmediata');
      }

      latestDocRef.current = updatedDoc;
      setDraftDoc(updatedDoc);
      setMissingBinaryError(null);
      if (onUpdateDocument) {
        await onUpdateDocument(updatedDoc, { silent: true, omitRawBase64: true });
      }
      notify('✅ Archivo reemplazado y verificado en PostgreSQL.');
    } catch (err: any) {
      notify(`❌ ${err?.message || 'Error reemplazando archivo.'}`);
    } finally {
      setIsReplacingBinary(false);
    }
  }, [currentDoc, onUpdateDocument, notify]);

  const recordEditedStyleCoord = useCallback((sheetIdx: number, r: number, c: number) => {
    if (isNaN(sheetIdx) || sheetIdx < 0 || isNaN(r) || r < 0 || isNaN(c) || c < 0) return;
    if (!userEditedStyleCoordsRef.current[sheetIdx]) {
      userEditedStyleCoordsRef.current[sheetIdx] = new Set<string>();
    }
    userEditedStyleCoordsRef.current[sheetIdx].add(`${r}-${c}`);
  }, []);

  const getActiveSheetIndex = useCallback((): number => {
    const sheets = latestFortuneSheetsRef.current;
    if (Array.isArray(sheets) && sheets.length > 0) {
      const activeIdx = sheets.findIndex((s) => Number(s?.status) === 1);
      if (activeIdx >= 0) return activeIdx;
    }
    return 0;
  }, []);

  // Auto-centrado automático al escribir o pegar texto nuevo cuando el interruptor está activo
  const applyAutoCenterToCoords = useCallback((coords: Array<{ r: number; c: number }>) => {
    if (!autoCenterRef.current || !workbookRef.current || coords.length === 0) return;
    queueMicrotask(() => {
      const wb = workbookRef.current;
      if (!wb || !autoCenterRef.current) return;
      const activeIdx = getActiveSheetIndex();
      const seen = new Set<string>();
      for (const { r, c } of coords) {
        if (isNaN(r) || isNaN(c) || r < 0 || c < 0) continue;
        const key = `${r}-${c}`;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const val = wb.getCellValue(r, c, { type: 'v' });
          const mVal = wb.getCellValue(r, c, { type: 'm' });
          const fVal = wb.getCellValue(r, c, { type: 'f' });
          const hasText =
            (val !== undefined && val !== null && val !== '') ||
            (mVal !== undefined && mVal !== null && mVal !== '') ||
            Boolean(fVal);
          if (!hasText) continue;
          const currentHt = wb.getCellValue(r, c, { type: 'ht' });
          if (currentHt !== 0 && String(currentHt) !== '0') {
            hasUserEditedDocRef.current = true;
            recordEditedStyleCoord(activeIdx, r, c);
            wb.setCellFormat(r, c, 'ht', '0');
          }
        } catch {}
      }
    });
  }, [getActiveSheetIndex, recordEditedStyleCoord]);

  const handleAfterUpdateCell = useCallback((row: number, column: number, _oldValue: any, newValue: any) => {
    hasUserEditedDocRef.current = true;
    if (!autoCenterRef.current || !workbookRef.current) return;
    const hasText =
      newValue !== null &&
      newValue !== undefined &&
      ((typeof newValue === 'object' &&
        ((newValue.v !== undefined && newValue.v !== null && newValue.v !== '') ||
          (newValue.m !== undefined && newValue.m !== null && newValue.m !== '') ||
          Boolean(newValue.f))) ||
        (typeof newValue !== 'object' && String(newValue) !== ''));
    if (!hasText) return;
    const htVal = typeof newValue === 'object' ? newValue?.ht : undefined;
    if (htVal !== 0 && String(htVal) !== '0') {
      try {
        recordEditedStyleCoord(getActiveSheetIndex(), row, column);
        workbookRef.current.setCellFormat(row, column, 'ht', '0');
      } catch {}
    }
  }, [getActiveSheetIndex, recordEditedStyleCoord]);

  const workbookHooks = useMemo(
    () => ({ afterUpdateCell: handleAfterUpdateCell }),
    [handleAfterUpdateCell]
  );

  // Filtrar operaciones reales de edición del usuario (ignora montaje inicial, resize, foco y selección)
  const handleFortuneSheetOp = useCallback((ops: Op[]) => {
    if (!Array.isArray(ops) || ops.length === 0) return;
    const withinMountSettle = workbookMountedAtRef.current > 0 && (Date.now() - workbookMountedAtRef.current) < 250;
    const hasExplicitStructuralOp = ops.some(
      (op) => op?.op === 'insertRowCol' || op?.op === 'deleteRowCol' || op?.op === 'addSheet' || op?.op === 'deleteSheet'
    );
    if (withinMountSettle && !hasExplicitStructuralOp) {
      return;
    }
    if (ops.some(isRealSheetMutationOp)) {
      hasUserEditedDocRef.current = true;
    }

    const activeIdx = getActiveSheetIndex();
    const STYLE_OP_KEYS = new Set(['bg', 'fc', 'bl', 'it', 'un', 'cl', 'fs', 'ff', 'ht', 'vt', 'tb', 'ct']);
    const hasStyleKeysInCellObj = (cellObj: any): boolean => {
      if (cellObj === null) return true;
      if (!cellObj || typeof cellObj !== 'object') return false;
      for (const k of STYLE_OP_KEYS) {
        if (k in cellObj) return true;
      }
      return false;
    };
    const coordsToCenter: Array<{ r: number; c: number }> = [];

    for (const op of ops) {
      if (!op) continue;
      if (op.op === 'insertRowCol' || op.op === 'deleteRowCol') {
        if (!userEditedStyleCoordsRef.current[activeIdx]) {
          userEditedStyleCoordsRef.current[activeIdx] = new Set<string>();
        }
        userEditedStyleCoordsRef.current[activeIdx].add('*');
        continue;
      }
      if (!Array.isArray(op.path) || op.path.length === 0) continue;
      const rootKey = String(op.path[0]);

      if (rootKey === 'zoomRatio' && typeof (op as any).value === 'number') {
        const z = Math.min(2, Math.max(0.5, Number(((op as any).value).toFixed(2))));
        setSheetZoom(z);
        continue;
      }

      if (rootKey === 'data' && op.path.length >= 3) {
        const r = Number(op.path[1]);
        const c = Number(op.path[2]);
        const subKey = op.path.length > 3 ? String(op.path[3]) : '';
        if (!isNaN(r) && !isNaN(c)) {
          if ((subKey && STYLE_OP_KEYS.has(subKey)) || (op.path.length === 3 && hasStyleKeysInCellObj((op as any).value))) {
            recordEditedStyleCoord(activeIdx, r, c);
          }
          if (autoCenterRef.current && (op.path.length === 3 || subKey === 'v' || subKey === 'm' || subKey === 'ct')) {
            coordsToCenter.push({ r, c });
          }
        }
      } else if (rootKey === 'data' && op.path.length === 2 && Array.isArray((op as any).value)) {
        const r = Number(op.path[1]);
        if (!isNaN(r)) {
          const rowArr = (op as any).value as any[];
          for (let c = 0; c < rowArr.length; c++) {
            const cellObj = rowArr[c];
            if (hasStyleKeysInCellObj(cellObj)) {
              recordEditedStyleCoord(activeIdx, r, c);
            }
            if (autoCenterRef.current && cellObj !== null && cellObj !== undefined) {
              coordsToCenter.push({ r, c });
            }
          }
        }
      } else if (rootKey === 'config' && op.path[1] === 'merge') {
        const valObj = (op as any).value;
        const mergeEntries: any[] = [];
        if (valObj && typeof valObj === 'object') {
          if (typeof valObj.r === 'number' && typeof valObj.c === 'number') {
            mergeEntries.push(valObj);
          } else {
            Object.values(valObj).forEach((entry) => {
              if (entry && typeof entry === 'object' && typeof (entry as any).r === 'number' && typeof (entry as any).c === 'number') {
                mergeEntries.push(entry);
              }
            });
          }
        }
        if (op.path.length >= 3 && typeof op.path[2] === 'string' && op.path[2].includes('_')) {
          const [mrStr, mcStr] = op.path[2].split('_');
          const mr = Number(mrStr);
          const mc = Number(mcStr);
          if (!isNaN(mr) && !isNaN(mc)) {
            recordEditedStyleCoord(activeIdx, mr, mc);
          }
        }
        for (const mEntry of mergeEntries) {
          const rs = Math.max(1, Number(mEntry.rs || 1));
          const cs = Math.max(1, Number(mEntry.cs || 1));
          for (let rr = mEntry.r; rr < mEntry.r + rs; rr++) {
            for (let cc = mEntry.c; cc < mEntry.c + cs; cc++) {
              recordEditedStyleCoord(activeIdx, rr, cc);
            }
          }
        }
      } else if (rootKey === 'config' && op.path[1] === 'borderInfo') {
        const valObj = (op as any).value;
        const borderItems = Array.isArray(valObj) ? valObj : valObj ? [valObj] : [];
        for (const bItem of borderItems) {
          if (!bItem || typeof bItem !== 'object') continue;
          if (bItem.rangeType === 'cell' && bItem.value) {
            recordEditedStyleCoord(activeIdx, Number(bItem.value.row_index), Number(bItem.value.col_index));
          } else if (bItem.rangeType === 'range' && Array.isArray(bItem.range)) {
            for (const rng of bItem.range) {
              const r0 = rng.row?.[0] ?? 0;
              const r1 = rng.row?.[1] ?? r0;
              const c0 = rng.column?.[0] ?? 0;
              const c1 = rng.column?.[1] ?? c0;
              for (let rr = r0; rr <= r1; rr++) {
                for (let cc = c0; cc <= c1; cc++) {
                  recordEditedStyleCoord(activeIdx, rr, cc);
                }
              }
            }
          }
        }
      }
    }

    if (coordsToCenter.length > 0) {
      applyAutoCenterToCoords(coordsToCenter);
    }
  }, [applyAutoCenterToCoords, getActiveSheetIndex, recordEditedStyleCoord]);

  const applySheetZoom = useCallback((nextZoomRaw: number) => {
    const clamped = Math.min(2, Math.max(0.5, Number(nextZoomRaw.toFixed(2))));
    setSheetZoom(clamped);
    const wb = workbookRef.current;
    if (wb) {
      try {
        const activeSheet = wb.getSheet?.();
        const ops: Op[] = [{ op: 'replace', path: ['zoomRatio'], value: clamped }];
        if (activeSheet?.id) {
          ops.push({ id: activeSheet.id, op: 'replace', path: ['zoomRatio'], value: clamped });
        }
        wb.applyOp(ops);
      } catch {}
    }
  }, []);

  // Detectar escritura activa dentro de cualquier celda o barra de fórmulas sin provocar re-renders en el padre
  const handleEditorInputCapture = useCallback(() => {
    if (!latestDocRef.current) return;
    hasUserEditedDocRef.current = true;
    isDirtyRef.current = true;
    editVersionRef.current += 1;
    if (savedResetTimerRef.current) {
      clearTimeout(savedResetTimerRef.current);
      savedResetTimerRef.current = null;
    }
    if (bgBinarySyncTimerRef.current) {
      clearTimeout(bgBinarySyncTimerRef.current);
      bgBinarySyncTimerRef.current = null;
    }
    notifySaveStatus('saving');
  }, [notifySaveStatus]);

  // Al perder el foco del editor (onBlur), confirmar la celda activa y guardar inmediatamente en PostgreSQL
  const handleEditorBlurCapture = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    const nextFocused = e.relatedTarget as Node | null;
    if (nextFocused && e.currentTarget.contains(nextFocused)) {
      return;
    }
    requestAnimationFrame(() => {
      if (!isMountedRef.current) return;
      if (isDirtyRef.current || autosaveTimerRef.current) {
        void flushPendingAutosave();
      }
    });
  }, [flushPendingAutosave]);

  // Trigger deferred idle autosave without interrupting active scrolling or typing
  const scheduleDeferredAutosave = useCallback(() => {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
    }
    if (idleAutosaveHandleRef.current !== null && typeof (window as any).cancelIdleCallback === 'function') {
      try { (window as any).cancelIdleCallback(idleAutosaveHandleRef.current); } catch {}
      idleAutosaveHandleRef.current = null;
    }

    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      if (!isMountedRef.current || !isDirtyRef.current) return;
      const timeSinceScroll = Date.now() - lastScrollAtRef.current;
      if (timeSinceScroll < SCROLL_IDLE_COOLDOWN_MS) {
        scheduleDeferredAutosave();
        return;
      }

      const runSave = () => {
        idleAutosaveHandleRef.current = null;
        if (!isMountedRef.current || !isDirtyRef.current) return;
        const snap = captureLiveWorkbookSnapshot(false);
        if (snap && isDirtyRef.current) {
          void persistDocSnapshotToDb(snap);
        } else if (!isDirtyRef.current && saveStatusRef.current === 'saving') {
          notifySaveStatus('idle');
        }
      };

      if (typeof (window as any).requestIdleCallback === 'function') {
        idleAutosaveHandleRef.current = (window as any).requestIdleCallback(runSave, { timeout: 300 });
      } else {
        setTimeout(runSave, 0);
      }
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [captureLiveWorkbookSnapshot, persistDocSnapshotToDb, notifySaveStatus]);

  // FortuneSheet live onChange: Cero conversión/serialización síncrona -> scroll e input ultra fluidos 60fps
  const handleFortuneSheetChange = useCallback((nextSheets: FortuneSheet[]) => {
    if (!latestDocRef.current || !Array.isArray(nextSheets) || nextSheets.length === 0) return;

    latestFortuneSheetsRef.current = nextSheets;

    // Si FortuneSheet disparó onChange sin una operación real de edición del usuario, ignorar completamente
    if (!hasUserEditedDocRef.current) {
      return;
    }

    isDirtyRef.current = true;
    editVersionRef.current += 1;
    if (savedResetTimerRef.current) {
      clearTimeout(savedResetTimerRef.current);
      savedResetTimerRef.current = null;
    }
    if (bgBinarySyncTimerRef.current) {
      clearTimeout(bgBinarySyncTimerRef.current);
      bgBinarySyncTimerRef.current = null;
    }
    notifySaveStatus('saving');
    scheduleDeferredAutosave();
  }, [notifySaveStatus, scheduleDeferredAutosave]);

  const handleOpenInComputerExcel = async (doc: UploadedDocument) => {
    try {
      let targetDoc = doc;
      if (latestDocRef.current && latestDocRef.current.id === doc.id) {
        const flushed = await flushPendingAutosave(true);
        if (flushed) targetDoc = flushed;
        else if (getDocVisualType(latestDocRef.current) === 'spreadsheet') {
          const rebuiltBase64 = await rebuildWorkbookBase64FromDocOffThread(latestDocRef.current);
          targetDoc = { ...latestDocRef.current, rawBase64: rebuiltBase64, sheetsModifiedAfterRaw: false };
        }
      }
      const isTargetSpreadsheet = getDocVisualType(targetDoc) === 'spreadsheet';
      if (isTargetSpreadsheet && !targetDoc.rawBase64 && !targetDoc.masterRawBase64 && (targetDoc.isDeferredPayload || targetDoc.hasRawBinary)) {
        const hydrated = await ensureUploadedDocumentLoaded(targetDoc.id);
        if (hydrated) targetDoc = hydrated;
      }
      await openDocumentInComputerExcel(targetDoc);
    } catch (err) {
      console.error('Error abriendo archivo en computador:', err);
      notify('No se pudo abrir el archivo en tu computador.');
    }
  };

  // Trigger native clean print for any previewable document without iframes or popups
  const handlePrintDocument = useCallback(async () => {
    if (!currentDoc) return;
    const vType = getDocVisualType(currentDoc);

    if (vType === 'pdf') {
      try {
        const loaded = await loadDocumentBinary(currentDoc);
        if (!loaded) return;
        pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(loaded.buffer.slice(0)) });
        const pdfDoc = await loadingTask.promise;
        const pages: string[] = [];
        for (let p = 1; p <= pdfDoc.numPages; p++) {
          const page = await pdfDoc.getPage(p);
          const vp = page.getViewport({ scale: 1.6 });
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.floor(vp.width));
          canvas.height = Math.max(1, Math.floor(vp.height));
          const ctx = canvas.getContext('2d');
          if (ctx) {
            await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
            pages.push(canvas.toDataURL('image/png'));
          }
        }
        try {
          await pdfDoc.cleanup();
          await loadingTask.destroy();
        } catch {}
        if (pages.length > 0) {
          setPrintPayload({ kind: 'pdf', title: currentDoc.name, pages });
        }
      } catch (err) {
        console.error('[Visor] Error preparando PDF para imprimir:', err);
      }
      return;
    }

    if (vType === 'spreadsheet') {
      const liveSnap = captureLiveWorkbookSnapshot(true) || latestDocRef.current || currentDoc;
      setPrintPayload({
        kind: 'spreadsheet',
        title: liveSnap.name,
        sheets: liveSnap.sheets || []
      });
      return;
    }

    if (vType === 'word') {
      const htmlForPrint = docxBodyRef.current?.innerHTML
        ? DOMPurify.sanitize(docxBodyRef.current.innerHTML)
        : docxHtml
          ? docxHtml
          : DOMPurify.sanitize(structuredPreviewSections.map(s => `<p>${s.body}</p>`).join(''));
      if (htmlForPrint) {
        setPrintPayload({ kind: 'word', title: currentDoc.name, html: htmlForPrint });
        return;
      }
    }

    if (vType === 'text') {
      setPrintPayload({ kind: 'text', title: currentDoc.name, text: textPreviewContent || '' });
      return;
    }

    if (vType === 'image' && (previewBlobUrl || inlineDocumentViewUrl)) {
      setPrintPayload({ kind: 'image', title: currentDoc.name, src: previewBlobUrl || inlineDocumentViewUrl || '' });
      return;
    }

    if (structuredPreviewSections.length > 0) {
      setPrintPayload({
        kind: 'text',
        title: currentDoc.name,
        text: structuredPreviewSections.map(s => `${s.title}\n${s.body}`).join('\n\n')
      });
    }
  }, [currentDoc, previewBlobUrl, inlineDocumentViewUrl, docxHtml, structuredPreviewSections, textPreviewContent, captureLiveWorkbookSnapshot]);

  useEffect(() => {
    if (!printPayload) return;
    document.body.classList.add('printing-hdv-document');
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      document.body.classList.remove('printing-hdv-document');
      setPrintPayload(null);
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    const raf = requestAnimationFrame(() => {
      try {
        window.print();
      } catch {
        cleanup();
      }
    });
    const fallbackTimer = setTimeout(cleanup, 60000);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(fallbackTimer);
      window.removeEventListener('afterprint', cleanup);
      document.body.classList.remove('printing-hdv-document');
    };
  }, [printPayload]);

  const handleDeleteClick = (docId: string, docName: string) => {
    if (!strictCanDelete) return;
    setPendingDeleteAction({ kind: 'document', id: docId, name: docName });
  };

  const handleDropFiles = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingFiles(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    if (onQuickUploadFiles) {
      await onQuickUploadFiles(files);
    } else {
      onTriggerUpload();
    }
  };

  const renderDocIcon = (doc: UploadedDocument) => {
    const vType = getDocVisualType(doc);
    if (vType === 'spreadsheet') return <FileSpreadsheet className="w-4 h-4" />;
    if (vType === 'pdf' || vType === 'word' || vType === 'text') return <FileText className="w-4 h-4" />;
    if (vType === 'image') return <ImageIcon className="w-4 h-4" />;
    return <FileIcon className="w-4 h-4" />;
  };

  return (
    <div
      onDragOver={(e) => { e.preventDefault(); setIsDraggingFiles(true); }}
      onDragLeave={() => setIsDraggingFiles(false)}
      onDrop={handleDropFiles}
      className={`space-y-4 ${
        isDraggingFiles ? 'ring-2 ring-emerald-500 rounded-2xl' : ''
      }`}
    >
      {/* Top Action Header */}
      <div className="bg-white rounded-2xl p-4 border border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center shrink-0">
            <FileSpreadsheet className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-bold text-slate-900">
                Archivero de Carpetas y Visor Interno
              </h3>
              <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200 tabular-nums">
                {documents.length} {documents.length === 1 ? 'archivo' : 'archivos'} • PostgreSQL
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Sube archivos Excel, PDF, Word, imágenes o cualquier documento. Haz clic en cualquier archivo para abrirlo dentro de la aplicación.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">

          {strictCanDelete && documents.length > 0 && onClearAllDocuments && (
            <button
              type="button"
              onClick={() => setPendingDeleteAction({ kind: 'clear_all', count: documents.length })}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5 text-rose-600" />
              <span>Vaciar ({documents.length})</span>
            </button>
          )}

          {onTriggerCreateExcel && (
            <button
              type="button"
              onClick={onTriggerCreateExcel}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FilePlus2 className="w-3.5 h-3.5 text-emerald-400" />
              <span>Nuevo Excel</span>
            </button>
          )}

          <button
            type="button"
            onClick={onTriggerUpload}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold transition-colors bg-emerald-600 hover:bg-emerald-700 text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Subir Archivo {activeFolder ? `a "${activeFolder.name}"` : ''}</span>
          </button>
        </div>
      </div>

      {/* Folder Breadcrumb (when inside a folder/subfolder) */}
      {activeFolderId && (
        <div className="bg-white border border-emerald-200 rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => onSelectFolder(activeFolder ? getEffectiveParentId(activeFolder) : null)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-200 text-xs font-bold transition-colors cursor-pointer"
              title="Subir un nivel"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{activeFolder && getEffectiveParentId(activeFolder) ? 'Subir Nivel' : 'Raíz'}</span>
            </button>

            <nav className="flex items-center gap-1 text-xs font-semibold text-slate-600 flex-wrap" aria-label="Ruta de carpetas">
              <button
                type="button"
                onClick={() => onSelectFolder(null)}
                className="px-2 py-1 rounded-lg hover:bg-slate-100 text-slate-700 hover:text-emerald-700 font-bold transition-colors cursor-pointer"
              >
                Archivero
              </button>
              {breadcrumbTrail.map((crumb, idx) => {
                const isLast = idx === breadcrumbTrail.length - 1;
                return (
                  <React.Fragment key={crumb.id}>
                    <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    {isLast ? (
                      <span className="inline-flex items-center gap-1.5 bg-emerald-50 text-emerald-800 px-2.5 py-1 rounded-lg border border-emerald-200 font-bold">
                        <FolderOpen className="w-3.5 h-3.5 text-emerald-600" />
                        <span>{crumb.name}</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onSelectFolder(crumb.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-emerald-50 text-slate-700 hover:text-emerald-800 font-bold transition-colors cursor-pointer"
                      >
                        <Folder className="w-3.5 h-3.5 text-amber-500" />
                        <span>{crumb.name}</span>
                      </button>
                    )}
                  </React.Fragment>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-xs text-slate-500 font-medium tabular-nums">
              {childFolders.length} {childFolders.length === 1 ? 'subcarpeta' : 'subcarpetas'} • {currentFolderDocuments.length} {currentFolderDocuments.length === 1 ? 'archivo' : 'archivos'}
            </span>
            <button
              type="button"
              onClick={() => openNewFolderModal(activeFolderId)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>+ Nueva Subcarpeta</span>
            </button>
          </div>
        </div>
      )}

      {/* Windows Explorer Toolbar ("Ordenar" + "Ver") & Unified Folders + Files Canvas + Details/Preview Side Panes */}
      {!isFullscreen && (
        <div className="bg-white rounded-2xl border border-slate-200 overflow-visible">
          {/* Explorer Command Bar */}
          <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2.5 rounded-t-2xl">
            <div className="flex items-center gap-2 min-w-0">
              <FolderOpen className="w-4 h-4 text-amber-500 shrink-0" />
              <h4 className="text-sm font-bold text-slate-900 truncate">
                {activeFolder ? activeFolder.name : 'Explorador de Archivos y Carpetas'}
              </h4>
              <span className="text-[11px] font-semibold text-slate-500 tabular-nums whitespace-nowrap">
                ({childFolders.length} {childFolders.length === 1 ? 'carpeta' : 'carpetas'} • {currentFolderDocuments.length} {currentFolderDocuments.length === 1 ? 'archivo' : 'archivos'})
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {/* Menú Desplegable: ORDENAR */}
              <div ref={sortMenuRef} className="relative">
                <button
                  ref={sortTriggerRef}
                  type="button"
                  onClick={() => {
                    if (!isSortMenuOpen) {
                      setSortMenuPlacement(computeExplorerMenuPlacement(sortTriggerRef.current));
                    }
                    setIsSortMenuOpen(prev => !prev);
                    setIsViewMenuOpen(false);
                  }}
                  aria-expanded={isSortMenuOpen}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isSortMenuOpen || sortBy !== 'native' || groupBy !== 'none'
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                      : 'bg-white border-slate-200 hover:border-slate-300 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <ArrowUpDown className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Ordenar</span>
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isSortMenuOpen ? 'rotate-180' : ''}`} />
                </button>

                {isSortMenuOpen && (
                  <div
                    style={{ maxHeight: `${sortMenuPlacement.maxHeight}px` }}
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                    onPointerDown={(e) => {
                      dropdownScrollDragRef.current = true;
                      e.stopPropagation();
                    }}
                    onTouchStart={(e) => e.stopPropagation()}
                    onTouchMove={(e) => e.stopPropagation()}
                    onWheel={(e) => e.stopPropagation()}
                    onScroll={(e) => e.stopPropagation()}
                    className={`absolute right-0 ${
                      sortMenuPlacement.openUpward ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
                    } w-72 max-w-[calc(100vw-2rem)] bg-white rounded-2xl border border-slate-200 shadow-2xl z-[120] p-1.5 text-xs text-slate-800 app-dropdown-scroll`}
                  >
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Criterio de ordenamiento
                    </div>
                    {[
                      { key: 'native' as ExplorerSortField, label: 'Orden nativo (Inserción)' },
                      { key: 'name' as ExplorerSortField, label: 'Nombre' },
                      { key: 'status' as ExplorerSortField, label: 'Estado' },
                      { key: 'modifiedAt' as ExplorerSortField, label: 'Fecha de modificación' },
                      { key: 'type' as ExplorerSortField, label: 'Tipo' },
                      { key: 'size' as ExplorerSortField, label: 'Tamaño' }
                    ].map(opt => {
                      const active = sortBy === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => handleSetSortBy(opt.key)}
                          className={`w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-left transition-colors cursor-pointer ${
                            active ? 'bg-emerald-50 text-emerald-900 font-bold' : 'hover:bg-slate-100 text-slate-700 font-medium'
                          }`}
                        >
                          <span className="truncate">{opt.label}</span>
                          {active && <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                        </button>
                      );
                    })}

                    {/* Subsección Más */}
                    <button
                      type="button"
                      onClick={() => setShowMoreSortFields(prev => !prev)}
                      className="w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-left hover:bg-slate-100 text-slate-700 font-semibold cursor-pointer mt-0.5"
                    >
                      <span>Más criterios</span>
                      <ChevronRight className={`w-3.5 h-3.5 text-slate-400 transition-transform ${showMoreSortFields ? 'rotate-90' : ''}`} />
                    </button>

                    {showMoreSortFields && (
                      <div className="pl-2 space-y-0.5 border-l-2 border-slate-200 ml-2 my-1">
                        {[
                          { key: 'createdAt' as ExplorerSortField, label: 'Fecha de creación' },
                          { key: 'author' as ExplorerSortField, label: 'Autores' },
                          { key: 'category' as ExplorerSortField, label: 'Categorías' },
                          { key: 'tags' as ExplorerSortField, label: 'Etiquetas' },
                          { key: 'title' as ExplorerSortField, label: 'Títulos' }
                        ].map(opt => {
                          const active = sortBy === opt.key;
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              onClick={() => handleSetSortBy(opt.key)}
                              className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-left transition-colors cursor-pointer ${
                                active ? 'bg-emerald-50 text-emerald-900 font-bold' : 'hover:bg-slate-100 text-slate-700 font-medium'
                              }`}
                            >
                              <span className="truncate">{opt.label}</span>
                              {active && <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="my-1.5 border-t border-slate-100" />
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Dirección
                    </div>
                    <div className="grid grid-cols-2 gap-1 px-1 pb-1">
                      <button
                        type="button"
                        onClick={() => handleSetSortDirection('asc')}
                        className={`px-2 py-1.5 rounded-lg flex items-center justify-center gap-1.5 font-semibold cursor-pointer ${
                          sortDirection === 'asc'
                            ? 'bg-emerald-600 text-white'
                            : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                        }`}
                      >
                        <ArrowUp className="w-3 h-3" />
                        <span>Ascendente</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSetSortDirection('desc')}
                        className={`px-2 py-1.5 rounded-lg flex items-center justify-center gap-1.5 font-semibold cursor-pointer ${
                          sortDirection === 'desc'
                            ? 'bg-emerald-600 text-white'
                            : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                        }`}
                      >
                        <ArrowDown className="w-3 h-3" />
                        <span>Descendente</span>
                      </button>
                    </div>

                    <div className="my-1.5 border-t border-slate-100" />
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1">
                      <Layers className="w-3 h-3" />
                      <span>Agrupar por</span>
                    </div>
                    <div className="space-y-0.5">
                      {[
                        { key: 'none' as ExplorerGroupField, label: 'Ninguno' },
                        { key: 'category' as ExplorerGroupField, label: 'Categorías' },
                        { key: 'type' as ExplorerGroupField, label: 'Tipo' },
                        { key: 'status' as ExplorerGroupField, label: 'Estado' },
                        { key: 'author' as ExplorerGroupField, label: 'Autores' },
                        { key: 'modifiedAt' as ExplorerGroupField, label: 'Fecha de modificación' }
                      ].map(opt => {
                        const active = groupBy === opt.key;
                        return (
                          <button
                            key={opt.key}
                            type="button"
                            onClick={() => handleSetGroupBy(opt.key)}
                            className={`w-full px-2.5 py-1.5 rounded-xl flex items-center justify-between text-left transition-colors cursor-pointer ${
                              active ? 'bg-emerald-50 text-emerald-900 font-bold' : 'hover:bg-slate-100 text-slate-700 font-medium'
                            }`}
                          >
                            <span className="truncate">{opt.label}</span>
                            {active && <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Menú Desplegable: VER (Estilo Explorador de Windows con iconos pequeños en cada opción) */}
              <div ref={viewMenuRef} className="relative">
                <button
                  ref={viewTriggerRef}
                  type="button"
                  onClick={() => {
                    if (!isViewMenuOpen) {
                      setViewMenuPlacement(computeExplorerMenuPlacement(viewTriggerRef.current));
                    }
                    setIsViewMenuOpen(prev => !prev);
                    setIsSortMenuOpen(false);
                  }}
                  aria-expanded={isViewMenuOpen}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isViewMenuOpen
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                      : 'bg-white border-slate-200 hover:border-slate-300 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Ver</span>
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isViewMenuOpen ? 'rotate-180' : ''}`} />
                </button>

                {isViewMenuOpen && (
                  <div
                    style={{ maxHeight: `${viewMenuPlacement.maxHeight}px` }}
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                    onPointerDown={(e) => {
                      dropdownScrollDragRef.current = true;
                      e.stopPropagation();
                    }}
                    onTouchStart={(e) => e.stopPropagation()}
                    onTouchMove={(e) => e.stopPropagation()}
                    onWheel={(e) => e.stopPropagation()}
                    onScroll={(e) => e.stopPropagation()}
                    className={`absolute right-0 ${
                      viewMenuPlacement.openUpward ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
                    } w-64 max-w-[calc(100vw-2rem)] bg-white rounded-2xl border border-slate-200 shadow-2xl z-[120] p-1.5 text-xs text-slate-800 app-dropdown-scroll`}
                  >
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Diseño de archivos y carpetas
                    </div>
                    {[
                      { mode: 'extra_large_icons' as WindowsViewMode, label: 'Iconos muy grandes', icon: Monitor },
                      { mode: 'large_icons' as WindowsViewMode, label: 'Iconos grandes', icon: Grid2X2 },
                      { mode: 'medium_icons' as WindowsViewMode, label: 'Iconos medianos', icon: LayoutGrid },
                      { mode: 'small_icons' as WindowsViewMode, label: 'Iconos pequeños', icon: Grid3X3 },
                      { mode: 'list' as WindowsViewMode, label: 'Lista', icon: List },
                      { mode: 'details' as WindowsViewMode, label: 'Detalles', icon: TableProperties },
                      { mode: 'tiles' as WindowsViewMode, label: 'Mosaicos', icon: Columns2 },
                      { mode: 'content' as WindowsViewMode, label: 'Contenido', icon: AlignJustify }
                    ].map(opt => {
                      const IconComp = opt.icon;
                      const active = winViewMode === opt.mode;
                      return (
                        <button
                          key={opt.mode}
                          type="button"
                          onClick={() => handleSetWinViewMode(opt.mode)}
                          className={`w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-left transition-colors cursor-pointer ${
                            active ? 'bg-emerald-50 text-emerald-900 font-bold' : 'hover:bg-slate-100 text-slate-700 font-medium'
                          }`}
                        >
                          <span className="flex items-center gap-2.5 min-w-0">
                            <IconComp className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-emerald-600' : 'text-slate-500'}`} />
                            <span className="truncate">{opt.label}</span>
                          </span>
                          {active && <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                        </button>
                      );
                    })}

                    <div className="my-1.5 border-t border-slate-100" />
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Mostrar paneles
                    </div>
                    <button
                      type="button"
                      onClick={toggleDetailsPane}
                      className={`w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-left transition-colors cursor-pointer ${
                        showDetailsPane ? 'bg-emerald-50 text-emerald-900 font-bold' : 'hover:bg-slate-100 text-slate-700 font-medium'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <PanelRight className={`w-3.5 h-3.5 ${showDetailsPane ? 'text-emerald-600' : 'text-slate-500'}`} />
                        <span>Panel de detalles</span>
                      </span>
                      {showDetailsPane && <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    </button>
                    <button
                      type="button"
                      onClick={togglePreviewPane}
                      className={`w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-left transition-colors cursor-pointer ${
                        showPreviewPane ? 'bg-emerald-50 text-emerald-900 font-bold' : 'hover:bg-slate-100 text-slate-700 font-medium'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <Eye className={`w-3.5 h-3.5 ${showPreviewPane ? 'text-emerald-600' : 'text-slate-500'}`} />
                        <span>Panel de vista previa</span>
                      </span>
                      {showPreviewPane && <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => openNewFolderModal(activeFolderId || null)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>{activeFolder ? 'Nueva Subcarpeta' : 'Nueva Carpeta'}</span>
              </button>
            </div>
          </div>

          {/* Unified Folders + Files Canvas + Optional Details / Preview Side Panes */}
          <div className={`p-4 flex flex-col ${showDetailsPane || showPreviewPane ? 'lg:flex-row gap-4' : ''}`}>
            <div className="flex-1 min-w-0 space-y-5">
              {sortedExplorerEntries.length === 0 ? (
                <div className="text-center py-8 text-slate-500 text-xs border border-dashed border-slate-200 rounded-xl bg-slate-50/50">
                  {activeFolder
                    ? `La carpeta "${activeFolder.name}" está vacía. Sube archivos o crea una subcarpeta.`
                    : 'No hay carpetas ni archivos creados todavía. Crea una carpeta o sube un archivo para comenzar.'}
                </div>
              ) : (
                groupedExplorerEntries.map((group) => {
                  const openEntry = (entry: ExplorerEntry) => {
                    if (entry.kind === 'folder') {
                      if (renamingFolderId !== entry.id) {
                        onSelectFolder(entry.id);
                      }
                    } else {
                      onSelectDocument(entry.id);
                      setIsViewerModalOpen(true);
                    }
                  };

                  const handleEntryPrimaryClick = (entry: ExplorerEntry) => {
                    const key = `${entry.kind}:${entry.id}`;
                    setSelectedExplorerKey(key);
                    if (showDetailsPane || showPreviewPane) {
                      if (entry.kind === 'file') {
                        onSelectDocument(entry.id);
                      }
                      return;
                    }
                    openEntry(entry);
                  };

                  const handleEntryDoubleClick = (entry: ExplorerEntry) => {
                    setSelectedExplorerKey(`${entry.kind}:${entry.id}`);
                    openEntry(entry);
                  };

                  const renderEntryGlyph = (entry: ExplorerEntry, sizePx: 'xl' | 'lg' | 'md' | 'sm' | 'xs') => {
                    const boxSize =
                      sizePx === 'xl'
                        ? 'w-16 h-16 rounded-2xl'
                        : sizePx === 'lg'
                          ? 'w-12 h-12 rounded-xl'
                          : sizePx === 'md'
                            ? 'w-10 h-10 rounded-xl'
                            : sizePx === 'sm'
                              ? 'w-7 h-7 rounded-lg'
                              : 'w-5 h-5 rounded-md';
                    const iconSize =
                      sizePx === 'xl'
                        ? 'w-9 h-9'
                        : sizePx === 'lg'
                          ? 'w-7 h-7'
                          : sizePx === 'md'
                            ? 'w-5 h-5'
                            : sizePx === 'sm'
                              ? 'w-4 h-4'
                              : 'w-3.5 h-3.5';

                    if (entry.kind === 'folder') {
                      const colorKey = entry.folder.color && FOLDER_COLOR_STYLES[entry.folder.color] ? entry.folder.color : 'amber';
                      const cStyle = FOLDER_COLOR_STYLES[colorKey];
                      return (
                        <div className={`${boxSize} ${cStyle.bg} ${cStyle.text} border ${cStyle.border} flex items-center justify-center shrink-0`}>
                          <FolderOpen className={iconSize} />
                        </div>
                      );
                    }
                    const vType = getDocVisualType(entry.doc);
                    const fileColor =
                      vType === 'spreadsheet'
                        ? 'bg-emerald-100 text-emerald-700 border-emerald-200'
                        : vType === 'pdf'
                          ? 'bg-rose-100 text-rose-700 border-rose-200'
                          : vType === 'word'
                            ? 'bg-blue-100 text-blue-700 border-blue-200'
                            : vType === 'image' || vType === 'svg'
                              ? 'bg-purple-100 text-purple-700 border-purple-200'
                              : vType === 'video'
                                ? 'bg-amber-100 text-amber-700 border-amber-200'
                                : vType === 'audio'
                                  ? 'bg-cyan-100 text-cyan-700 border-cyan-200'
                                  : 'bg-slate-100 text-slate-700 border-slate-200';
                    const IconC =
                      vType === 'spreadsheet'
                        ? FileSpreadsheet
                        : vType === 'image' || vType === 'svg'
                          ? ImageIcon
                          : vType === 'video'
                            ? Film
                            : vType === 'audio'
                              ? Music
                              : vType === 'pdf' || vType === 'word' || vType === 'text'
                                ? FileText
                                : FileIcon;
                    return (
                      <div className={`${boxSize} ${fileColor} border flex items-center justify-center shrink-0`}>
                        <IconC className={iconSize} />
                      </div>
                    );
                  };

                  const renderInlineFolderRename = (entry: ExplorerEntry) => {
                    if (entry.kind !== 'folder' || renamingFolderId !== entry.id) return null;
                    return (
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="text"
                          value={renameFolderInput}
                          onChange={(e) => setRenameFolderInput(e.target.value)}
                          className="w-full px-2 py-1 text-xs font-bold border border-emerald-400 rounded-lg bg-white text-slate-900 focus:outline-none"
                          autoFocus
                          onKeyDown={async (e) => {
                            if (e.key === 'Enter' && renameFolderInput.trim() && onUpdateFolder) {
                              await onUpdateFolder(entry.id, { name: renameFolderInput.trim() });
                              setRenamingFolderId(null);
                            } else if (e.key === 'Escape') {
                              setRenamingFolderId(null);
                            }
                          }}
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            if (renameFolderInput.trim() && onUpdateFolder) {
                              await onUpdateFolder(entry.id, { name: renameFolderInput.trim() });
                            }
                            setRenamingFolderId(null);
                          }}
                          className="p-1 bg-emerald-600 text-white rounded-md cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  };

                  const renderEntryQuickControls = (entry: ExplorerEntry, compact = false) => {
                    if (entry.kind === 'folder') {
                      const descendantSet = getDescendantFolderIds(entry.id);
                      return (
                        <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                          {(showDetailsPane || showPreviewPane) && (
                            <button
                              type="button"
                              onClick={() => openEntry(entry)}
                              className="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold cursor-pointer"
                            >
                              Abrir
                            </button>
                          )}
                          {!compact && onUpdateFolder && folders.length > 1 && (
                            <select
                              value={getEffectiveParentId(entry.folder) || ''}
                              onChange={(e) => onUpdateFolder(entry.id, { parentFolderId: e.target.value || null })}
                              className="text-[11px] font-semibold bg-white border border-slate-200 rounded-lg px-1.5 py-0.5 text-slate-700 max-w-[125px] truncate focus:outline-none focus:ring-1 focus:ring-emerald-500 cursor-pointer"
                              title="Mover carpeta"
                            >
                              <option value="">Raíz</option>
                              {flattenedFolderOptions
                                .filter(opt => !descendantSet.has(opt.folder.id))
                                .map(opt => (
                                  <option key={opt.folder.id} value={opt.folder.id}>{opt.label}</option>
                                ))}
                            </select>
                          )}
                          {onUpdateFolder && renamingFolderId !== entry.id && (
                            <button
                              type="button"
                              onClick={() => {
                                setRenamingFolderId(entry.id);
                                setRenameFolderInput(entry.folder.name);
                              }}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 transition-colors cursor-pointer"
                              title="Renombrar carpeta"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {strictCanDelete && (
                            <button
                              type="button"
                              onClick={() => {
                                const targetDest = getEffectiveParentId(entry.folder) ? 'la carpeta superior' : 'la raíz';
                                setPendingDeleteAction({
                                  kind: 'folder',
                                  id: entry.id,
                                  name: entry.folder.name,
                                  targetDest
                                });
                              }}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                              title={`Eliminar "${entry.folder.name}" (Solo Administrador)`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    }

                    return (
                      <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                        {(showDetailsPane || showPreviewPane) && (
                          <button
                            type="button"
                            onClick={() => openEntry(entry)}
                            className="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold cursor-pointer"
                          >
                            Ver
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleOpenInComputerExcel(entry.doc)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-800 border border-slate-200 hover:border-emerald-300 text-[11px] font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          title="Descargar copia al dispositivo"
                        >
                          <Download className="w-3 h-3" />
                          {!compact && <span>Descargar</span>}
                        </button>
                        {!compact && onMoveDocument && folders.length > 0 && (
                          <select
                            value={entry.doc.folderId || ''}
                            onChange={(e) => onMoveDocument(entry.id, e.target.value || null)}
                            className="text-[11px] font-semibold bg-white border border-slate-200 rounded-lg px-1.5 py-0.5 text-slate-700 max-w-[125px] truncate focus:outline-none focus:ring-1 focus:ring-emerald-500 cursor-pointer"
                            title="Mover archivo a carpeta"
                          >
                            <option value="">Raíz</option>
                            {flattenedFolderOptions.map(opt => (
                              <option key={opt.folder.id} value={opt.folder.id}>{opt.label}</option>
                            ))}
                          </select>
                        )}
                        {strictCanDelete && (
                          <button
                            type="button"
                            onClick={() => handleDeleteClick(entry.id, entry.name)}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                            title={`Eliminar "${entry.name}" (Solo Administrador)`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  };

                  return (
                    <div key={group.key} className="space-y-2.5">
                      {group.label && (
                        <div className="flex items-center gap-2 pb-1 border-b border-slate-200">
                          <span className="text-xs font-bold text-emerald-800">{group.label}</span>
                          <span className="text-[11px] text-slate-400 font-semibold tabular-nums">
                            ({group.entries.length})
                          </span>
                        </div>
                      )}

                      {/* 1. DETALLES (Tabla tipo Explorador de Windows con encabezados ordenables) */}
                      {winViewMode === 'details' ? (
                        <div className="overflow-x-auto border border-slate-200 rounded-xl">
                          <table className="w-full text-left border-collapse text-xs">
                            <thead>
                              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                                {[
                                  { field: 'name' as ExplorerSortField, label: 'Nombre' },
                                  { field: 'status' as ExplorerSortField, label: 'Estado' },
                                  { field: 'modifiedAt' as ExplorerSortField, label: 'Fecha modif.' },
                                  { field: 'type' as ExplorerSortField, label: 'Tipo' },
                                  { field: 'size' as ExplorerSortField, label: 'Tamaño' },
                                  { field: 'category' as ExplorerSortField, label: 'Categoría' },
                                  { field: 'author' as ExplorerSortField, label: 'Autor' }
                                ].map(col => (
                                  <th
                                    key={col.field}
                                    onClick={() => handleSetSortBy(col.field)}
                                    className="px-3 py-2.5 cursor-pointer hover:bg-slate-100 whitespace-nowrap select-none"
                                  >
                                    <span className="inline-flex items-center gap-1">
                                      <span>{col.label}</span>
                                      {sortBy === col.field && (
                                        sortDirection === 'asc'
                                          ? <ArrowUp className="w-3 h-3 text-emerald-600" />
                                          : <ArrowDown className="w-3 h-3 text-emerald-600" />
                                      )}
                                    </span>
                                  </th>
                                ))}
                                <th className="px-3 py-2.5 text-right whitespace-nowrap">Acciones</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {group.entries.map((entry) => {
                                const isSel =
                                  selectedExplorerEntry?.id === entry.id && selectedExplorerEntry?.kind === entry.kind;
                                return (
                                  <tr
                                    key={`${entry.kind}:${entry.id}`}
                                    onClick={() => handleEntryPrimaryClick(entry)}
                                    onDoubleClick={() => handleEntryDoubleClick(entry)}
                                    className={`cursor-pointer transition-colors ${
                                      isSel ? 'bg-emerald-50/70' : 'hover:bg-slate-50'
                                    }`}
                                  >
                                    <td className="px-3 py-2 font-bold text-slate-900 max-w-[260px]">
                                      <div className="flex items-center gap-2 min-w-0">
                                        {renderEntryGlyph(entry, 'xs')}
                                        <div className="min-w-0 flex-1">
                                          {renderInlineFolderRename(entry) || (
                                            <span className="truncate block" title={entry.name}>{entry.name}</span>
                                          )}
                                        </div>
                                      </div>
                                    </td>
                                    <td className="px-3 py-2 whitespace-nowrap">
                                      <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-semibold text-[11px]">
                                        {entry.status}
                                      </span>
                                    </td>
                                    <td className="px-3 py-2 text-slate-500 tabular-nums whitespace-nowrap">
                                      {entry.modifiedAtIso ? new Date(entry.modifiedAtIso).toLocaleDateString('es-ES') : '—'}
                                    </td>
                                    <td className="px-3 py-2 text-slate-600 whitespace-nowrap">{entry.typeLabel}</td>
                                    <td className="px-3 py-2 text-slate-600 tabular-nums whitespace-nowrap">{entry.sizeDisplay}</td>
                                    <td className="px-3 py-2 text-slate-600 whitespace-nowrap">{entry.category}</td>
                                    <td className="px-3 py-2 text-slate-600 whitespace-nowrap">{entry.author}</td>
                                    <td className="px-3 py-2 text-right whitespace-nowrap">
                                      <div className="inline-flex justify-end">{renderEntryQuickControls(entry, false)}</div>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      ) : winViewMode === 'content' ? (
                        /* 2. CONTENIDO */
                        <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden bg-white">
                          {group.entries.map((entry) => {
                            const isSel =
                              selectedExplorerEntry?.id === entry.id && selectedExplorerEntry?.kind === entry.kind;
                            return (
                              <div
                                key={`${entry.kind}:${entry.id}`}
                                onClick={() => handleEntryPrimaryClick(entry)}
                                onDoubleClick={() => handleEntryDoubleClick(entry)}
                                className={`p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 cursor-pointer transition-colors ${
                                  isSel ? 'bg-emerald-50/60' : 'hover:bg-slate-50'
                                }`}
                              >
                                <div className="flex items-start gap-3 min-w-0 flex-1">
                                  {renderEntryGlyph(entry, 'md')}
                                  <div className="min-w-0 flex-1 space-y-1">
                                    {renderInlineFolderRename(entry) || (
                                      <div className="flex items-center gap-2 flex-wrap">
                                        <span className="text-xs font-bold text-slate-900 truncate">{entry.name}</span>
                                        <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-semibold">
                                          {entry.category}
                                        </span>
                                        <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-semibold">
                                          {entry.status}
                                        </span>
                                      </div>
                                    )}
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500 tabular-nums">
                                      <span>Tipo: <strong className="text-slate-700">{entry.typeLabel}</strong></span>
                                      <span>Tamaño: <strong className="text-slate-700">{entry.sizeDisplay}</strong></span>
                                      <span>Autor: <strong className="text-slate-700">{entry.author}</strong></span>
                                      <span>Modif.: {entry.modifiedAtIso ? new Date(entry.modifiedAtIso).toLocaleDateString('es-ES') : '—'}</span>
                                      {entry.tags.length > 0 && <span>Etiquetas: {entry.tagsDisplay}</span>}
                                    </div>
                                  </div>
                                </div>
                                {renderEntryQuickControls(entry, false)}
                              </div>
                            );
                          })}
                        </div>
                      ) : winViewMode === 'list' ? (
                        /* 3. LISTA COMPACTA */
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                          {group.entries.map((entry) => {
                            const isSel =
                              selectedExplorerEntry?.id === entry.id && selectedExplorerEntry?.kind === entry.kind;
                            return (
                              <div
                                key={`${entry.kind}:${entry.id}`}
                                onClick={() => handleEntryPrimaryClick(entry)}
                                onDoubleClick={() => handleEntryDoubleClick(entry)}
                                className={`px-2.5 py-1.5 rounded-lg border flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                                  isSel
                                    ? 'bg-emerald-50 border-emerald-400'
                                    : 'bg-slate-50/60 border-slate-200 hover:bg-white hover:border-emerald-300'
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  {renderEntryGlyph(entry, 'xs')}
                                  <div className="min-w-0 flex-1">
                                    {renderInlineFolderRename(entry) || (
                                      <span className="text-xs font-semibold text-slate-900 truncate block" title={entry.name}>
                                        {entry.name}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                {renderEntryQuickControls(entry, true)}
                              </div>
                            );
                          })}
                        </div>
                      ) : winViewMode === 'small_icons' ? (
                        /* 4. ICONOS PEQUEÑOS */
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-2">
                          {group.entries.map((entry) => {
                            const isSel =
                              selectedExplorerEntry?.id === entry.id && selectedExplorerEntry?.kind === entry.kind;
                            return (
                              <div
                                key={`${entry.kind}:${entry.id}`}
                                onClick={() => handleEntryPrimaryClick(entry)}
                                onDoubleClick={() => handleEntryDoubleClick(entry)}
                                className={`p-2 rounded-xl border flex items-center gap-2 cursor-pointer transition-colors ${
                                  isSel
                                    ? 'bg-emerald-50 border-emerald-400'
                                    : 'bg-slate-50/70 border-slate-200 hover:bg-white hover:border-emerald-300'
                                }`}
                              >
                                {renderEntryGlyph(entry, 'sm')}
                                <div className="min-w-0 flex-1">
                                  {renderInlineFolderRename(entry) || (
                                    <>
                                      <p className="text-[11px] font-bold text-slate-900 truncate" title={entry.name}>
                                        {entry.name}
                                      </p>
                                      <p className="text-[10px] text-slate-500 truncate">{entry.sizeDisplay}</p>
                                    </>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : winViewMode === 'tiles' ? (
                        /* 5. MOSAICOS */
                        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                          {group.entries.map((entry) => {
                            const isSel =
                              selectedExplorerEntry?.id === entry.id && selectedExplorerEntry?.kind === entry.kind;
                            return (
                              <div
                                key={`${entry.kind}:${entry.id}`}
                                onClick={() => handleEntryPrimaryClick(entry)}
                                onDoubleClick={() => handleEntryDoubleClick(entry)}
                                className={`p-3 rounded-xl border flex flex-col justify-between gap-2.5 cursor-pointer transition-all ${
                                  isSel
                                    ? 'bg-emerald-50/70 border-emerald-500 ring-1 ring-emerald-500/20'
                                    : 'bg-slate-50/70 border-slate-200 hover:bg-white hover:border-emerald-300'
                                }`}
                              >
                                <div className="flex items-center gap-3 min-w-0">
                                  {renderEntryGlyph(entry, 'lg')}
                                  <div className="min-w-0 flex-1">
                                    {renderInlineFolderRename(entry) || (
                                      <>
                                        <p className="text-xs font-bold text-slate-900 truncate" title={entry.name}>{entry.name}</p>
                                        <p className="text-[11px] text-slate-500 truncate">{entry.typeLabel}</p>
                                        <p className="text-[11px] text-slate-500 tabular-nums truncate">
                                          {entry.sizeDisplay} • {entry.status}
                                        </p>
                                      </>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center justify-end pt-2 border-t border-slate-200/70">
                                  {renderEntryQuickControls(entry, false)}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        /* 6, 7, 8. ICONOS MUY GRANDES / GRANDES / MEDIANOS */
                        <div
                          className={
                            winViewMode === 'extra_large_icons'
                              ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4'
                              : winViewMode === 'large_icons'
                                ? 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3.5'
                                : 'grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3'
                          }
                        >
                          {group.entries.map((entry) => {
                            const isSel =
                              selectedExplorerEntry?.id === entry.id && selectedExplorerEntry?.kind === entry.kind;
                            const glyphSize =
                              winViewMode === 'extra_large_icons'
                                ? 'xl'
                                : winViewMode === 'large_icons'
                                  ? 'lg'
                                  : 'md';
                            const isLargeVertical = winViewMode === 'extra_large_icons' || winViewMode === 'large_icons';
                            return (
                              <div
                                key={`${entry.kind}:${entry.id}`}
                                onClick={() => handleEntryPrimaryClick(entry)}
                                onDoubleClick={() => handleEntryDoubleClick(entry)}
                                className={`p-3.5 rounded-xl border transition-all cursor-pointer flex flex-col justify-between gap-2.5 ${
                                  isSel
                                    ? 'bg-emerald-50/70 border-emerald-500 ring-1 ring-emerald-500/20'
                                    : 'bg-slate-50/70 border-slate-200 hover:border-emerald-300 hover:bg-white'
                                }`}
                              >
                                <div className={isLargeVertical ? 'flex flex-col items-center text-center gap-2.5 pt-1' : 'flex items-start gap-2.5 min-w-0'}>
                                  {renderEntryGlyph(entry, glyphSize)}
                                  <div className="min-w-0 w-full">
                                    {renderInlineFolderRename(entry) || (
                                      <>
                                        <p className="text-xs font-bold text-slate-900 truncate" title={entry.name}>
                                          {entry.name}
                                        </p>
                                        <p className="text-[11px] text-slate-500 tabular-nums truncate mt-0.5">
                                          {entry.kind === 'folder'
                                            ? entry.sizeDisplay
                                            : `${entry.typeLabel} • ${entry.sizeDisplay}`}
                                        </p>
                                        {winViewMode === 'extra_large_icons' && (
                                          <p className="text-[10px] text-slate-400 tabular-nums mt-0.5 truncate">
                                            {entry.category} • {entry.modifiedAtIso ? new Date(entry.modifiedAtIso).toLocaleDateString('es-ES') : '—'}
                                          </p>
                                        )}
                                      </>
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center justify-between gap-1.5 pt-2 border-t border-slate-200/70" onClick={(e) => e.stopPropagation()}>
                                  <span className="text-[10px] font-semibold text-slate-400 truncate">
                                    {entry.status}
                                  </span>
                                  {renderEntryQuickControls(entry, winViewMode === 'large_icons')}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* PANEL LATERAL DERECHO: VISTA PREVIA Y/O DETALLES (Estilo Windows Explorer) */}
            {(showPreviewPane || showDetailsPane) && (
              <aside className="w-full lg:w-80 xl:w-96 shrink-0 bg-slate-50/90 border border-slate-200 rounded-2xl p-4 space-y-4 self-start">
                {!selectedExplorerEntry ? (
                  <div className="text-center py-8 text-xs text-slate-400">
                    Selecciona un archivo o carpeta para ver sus detalles o vista previa.
                  </div>
                ) : (
                  <>
                    {/* Header del elemento seleccionado */}
                    <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-200">
                      <div className="min-w-0">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">
                          {selectedExplorerEntry.kind === 'folder' ? 'Carpeta seleccionada' : selectedExplorerEntry.typeLabel}
                        </span>
                        <h5 className="text-sm font-bold text-slate-900 break-words mt-0.5">
                          {selectedExplorerEntry.name}
                        </h5>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (selectedExplorerEntry.kind === 'folder') {
                            onSelectFolder(selectedExplorerEntry.id);
                          } else {
                            onSelectDocument(selectedExplorerEntry.id);
                            setIsViewerModalOpen(true);
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {selectedExplorerEntry.kind === 'folder' ? 'Entrar' : 'Abrir / Editar'}
                      </button>
                    </div>

                    {/* Panel de Vista Previa */}
                    {showPreviewPane && (
                      <div className="space-y-2.5">
                        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                          <Eye className="w-3.5 h-3.5 text-emerald-600" />
                          <span>Vista Previa</span>
                        </div>
                        {selectedExplorerEntry.kind === 'folder' ? (
                          <div className="p-4 rounded-xl bg-white border border-slate-200 text-center space-y-2">
                            <FolderOpen className="w-10 h-10 text-amber-500 mx-auto" />
                            <p className="text-xs font-semibold text-slate-700">{selectedExplorerEntry.sizeDisplay}</p>
                            {selectedExplorerEntry.folder.description && (
                              <p className="text-[11px] text-slate-500">{selectedExplorerEntry.folder.description}</p>
                            )}
                          </div>
                        ) : (() => {
                          const doc = selectedExplorerEntry.doc;
                          const vType = getDocVisualType(doc);
                          if (vType === 'spreadsheet' && Array.isArray(doc.sheets) && doc.sheets[0] && !doc.sheets[0].isDeferred) {
                            const s0 = doc.sheets[0];
                            const previewRows = (s0.rows || []).slice(0, 5);
                            const previewColCount = Math.min(4, Math.max(s0.headers?.length || 0, ...previewRows.map(r => (Array.isArray(r) ? r.length : 0)), 1));
                            const mergeOriginMap = new Map<string, { rowSpan: number; colSpan: number }>();
                            const coveredSet = new Set<string>();
                            for (const m of s0.merges || []) {
                              if (m.startRow >= previewRows.length || m.startCol >= previewColCount) continue;
                              const er = Math.min(m.endRow, previewRows.length - 1);
                              const ec = Math.min(m.endCol, previewColCount - 1);
                              mergeOriginMap.set(`${m.startRow}-${m.startCol}`, {
                                rowSpan: Math.max(1, er - m.startRow + 1),
                                colSpan: Math.max(1, ec - m.startCol + 1)
                              });
                              for (let r = m.startRow; r <= er; r++) {
                                for (let c = m.startCol; c <= ec; c++) {
                                  if (r !== m.startRow || c !== m.startCol) coveredSet.add(`${r}-${c}`);
                                }
                              }
                            }
                            return (
                              <div className="rounded-xl bg-white border border-slate-200 overflow-hidden">
                                <div className="px-2.5 py-1.5 bg-emerald-50 border-b border-emerald-100 text-[10px] font-bold text-emerald-800 flex items-center justify-between">
                                  <span>{s0.name}</span>
                                  <span>{doc.sheets.length} {doc.sheets.length === 1 ? 'hoja' : 'hojas'}</span>
                                </div>
                                <div className="overflow-x-auto max-h-44">
                                  <table className="w-full text-[10px] border-collapse">
                                    <tbody>
                                      {previewRows.map((row, rI) => (
                                        <tr key={rI} className="border-b border-slate-100">
                                          {Array.from({ length: previewColCount }).map((_, cI) => {
                                            const coord = `${rI}-${cI}`;
                                            if (coveredSet.has(coord)) return null;
                                            const merge = mergeOriginMap.get(coord);
                                            const disp = s0.cellDisplayValues?.[coord];
                                            const cellVal = Array.isArray(row) ? row[cI] : '';
                                            return (
                                              <td
                                                key={cI}
                                                rowSpan={merge?.rowSpan}
                                                colSpan={merge?.colSpan}
                                                className="px-1.5 py-1 border-r border-slate-100 truncate max-w-[85px] text-slate-700"
                                              >
                                                {disp !== undefined && disp !== '' ? disp : (cellVal !== null && cellVal !== undefined ? String(cellVal) : '')}
                                              </td>
                                            );
                                          })}
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            );
                          }
                          if (vType === 'image' && doc.rawBase64) {
                            return (
                              <div className="rounded-xl bg-white border border-slate-200 p-2 flex justify-center">
                                <img src={doc.rawBase64} alt={doc.name} className="max-h-44 object-contain rounded-lg" />
                              </div>
                            );
                          }
                          return (
                            <div className="p-4 rounded-xl bg-white border border-slate-200 text-center space-y-2">
                              <FileText className="w-9 h-9 text-emerald-600 mx-auto" />
                              <p className="text-[11px] text-slate-600">
                                {doc.totalRows ? `${doc.totalRows} filas • ${doc.sheets?.length || 1} hojas` : selectedExplorerEntry.sizeDisplay}
                              </p>
                            </div>
                          );
                        })()}
                      </div>
                    )}

                    {/* Panel de Detalles (y edición rápida de Categoría, Estado, Etiquetas y Título en PostgreSQL) */}
                    {showDetailsPane && (
                      <div className="space-y-3 pt-2 border-t border-slate-200">
                        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                          <Info className="w-3.5 h-3.5 text-emerald-600" />
                          <span>Detalles del elemento</span>
                        </div>
                        <dl className="grid grid-cols-2 gap-2 text-[11px] bg-white p-3 rounded-xl border border-slate-200">
                          <div>
                            <dt className="text-slate-400 font-semibold">Tamaño / Contenido</dt>
                            <dd className="font-bold text-slate-800 tabular-nums mt-0.5">{selectedExplorerEntry.sizeDisplay}</dd>
                          </div>
                          <div>
                            <dt className="text-slate-400 font-semibold">Autor</dt>
                            <dd className="font-bold text-slate-800 truncate mt-0.5">{selectedExplorerEntry.author}</dd>
                          </div>
                          <div>
                            <dt className="text-slate-400 font-semibold">Creación</dt>
                            <dd className="font-semibold text-slate-700 tabular-nums mt-0.5">
                              {selectedExplorerEntry.createdAtIso ? new Date(selectedExplorerEntry.createdAtIso).toLocaleDateString('es-ES') : '—'}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-slate-400 font-semibold">Modificación</dt>
                            <dd className="font-semibold text-slate-700 tabular-nums mt-0.5">
                              {selectedExplorerEntry.modifiedAtIso ? new Date(selectedExplorerEntry.modifiedAtIso).toLocaleDateString('es-ES') : '—'}
                            </dd>
                          </div>
                        </dl>

                        <div className="space-y-2 bg-white p-3 rounded-xl border border-slate-200 text-xs">
                          <div>
                            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">Estado</label>
                            <input
                              type="text"
                              value={metaStatusInput}
                              onChange={(e) => setMetaStatusInput(e.target.value)}
                              placeholder="Ej. Vigente, Revisado, Archivado"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">Categoría</label>
                            <input
                              type="text"
                              value={metaCategoryInput}
                              onChange={(e) => setMetaCategoryInput(e.target.value)}
                              placeholder="Ej. Bombas, Calderas, Manuales"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1 flex items-center gap-1">
                              <Tag className="w-3 h-3" />
                              <span>Etiquetas (separadas por coma)</span>
                            </label>
                            <input
                              type="text"
                              value={metaTagsInput}
                              onChange={(e) => setMetaTagsInput(e.target.value)}
                              placeholder="Ej. sótano, preventivo, 2026"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">Título / Descripción</label>
                            <input
                              type="text"
                              value={metaTitleInput}
                              onChange={(e) => setMetaTitleInput(e.target.value)}
                              placeholder="Título descriptivo..."
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              const parsedTags = metaTagsInput.split(',').map(t => t.trim()).filter(Boolean);
                              if (selectedExplorerEntry.kind === 'folder' && onUpdateFolder) {
                                await onUpdateFolder(selectedExplorerEntry.id, {
                                  status: metaStatusInput.trim() || undefined,
                                  category: metaCategoryInput.trim() || undefined,
                                  tags: parsedTags,
                                  title: metaTitleInput.trim() || undefined,
                                  description: metaTitleInput.trim() || selectedExplorerEntry.folder.description
                                });
                                notify('Detalles de carpeta guardados');
                              } else if (selectedExplorerEntry.kind === 'file' && onUpdateDocument) {
                                await onUpdateDocument(
                                  {
                                    ...selectedExplorerEntry.doc,
                                    status: metaStatusInput.trim() || undefined,
                                    category: metaCategoryInput.trim() || undefined,
                                    tags: parsedTags,
                                    title: metaTitleInput.trim() || undefined,
                                    notes: metaTitleInput.trim() || selectedExplorerEntry.doc.notes
                                  },
                                  { silent: true, omitRawBase64: true }
                                );
                                notify('Detalles del archivo guardados');
                              }
                            }}
                            className="w-full mt-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
                          >
                            <Save className="w-3.5 h-3.5 text-emerald-400" />
                            <span>Guardar Metadatos</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </aside>
            )}
          </div>
        </div>
      )}

      {/* New Folder / Subfolder Modal */}
      {isNewFolderModalOpen && (
        <div className="fixed inset-0 z-[2200] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const cleanName = newFolderNameInput.trim();
              if (!cleanName) return;
              const targetParent = newFolderParentId ?? activeFolderId ?? null;
              const chosenColor = newFolderColor;
              const chosenDesc = newFolderDesc.trim() || undefined;
              setNewFolderNameInput('');
              setNewFolderDesc('');
              setNewFolderColor('amber');
              setIsNewFolderModalOpen(false);
              Promise.resolve(onCreateFolder(cleanName, chosenColor, chosenDesc, targetParent)).catch((err) => {
                console.error('Error creating folder:', err);
              });
            }}
            className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl border border-slate-200"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <FolderPlus className="w-5 h-5 text-emerald-600" />
                <h3 className="text-sm font-bold text-slate-900">
                  {newFolderParentId ? 'Crear Nueva Subcarpeta' : 'Crear Nueva Carpeta'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsNewFolderModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Ubicación / Carpeta Padre
                </label>
                <select
                  value={newFolderParentId || ''}
                  onChange={(e) => setNewFolderParentId(e.target.value || null)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="">Raíz del Archivero (Carpeta Principal)</option>
                  {flattenedFolderOptions.map(opt => (
                    <option key={opt.folder.id} value={opt.folder.id}>{opt.label}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nombre de la {newFolderParentId ? 'Subcarpeta' : 'Carpeta'} *
                </label>
                <input
                  type="text"
                  required
                  value={newFolderNameInput}
                  onChange={(e) => setNewFolderNameInput(e.target.value)}
                  placeholder="Ej. Cuarto de Bombas, Chillers 2026, Manuales..."
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-emerald-500 text-xs text-slate-900"
                  autoFocus
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Descripción breve (opcional)
                </label>
                <input
                  type="text"
                  value={newFolderDesc}
                  onChange={(e) => setNewFolderDesc(e.target.value)}
                  placeholder="Ej. Hojas de vida, fichas técnicas y manuales PDF"
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-emerald-500 text-xs text-slate-900"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Color identificador
                </label>
                <div className="flex items-center gap-2">
                  {Object.entries(FOLDER_COLOR_STYLES).map(([key, style]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setNewFolderColor(key)}
                      className={`w-7 h-7 rounded-full ${style.badge} transition-transform cursor-pointer flex items-center justify-center ${
                        newFolderColor === key ? 'ring-2 ring-offset-2 ring-slate-900 scale-110' : 'opacity-75 hover:opacity-100'
                      }`}
                    >
                      {newFolderColor === key && <Check className="w-3.5 h-3.5 text-white" />}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setIsNewFolderModalOpen(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={!newFolderNameInput.trim()}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold transition-colors cursor-pointer"
              >
                {newFolderParentId ? 'Crear Subcarpeta' : 'Crear Carpeta'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Quick Upload Callout when current folder has no files yet (folders may still exist) */}
      {currentFolderDocuments.length === 0 && childFolders.length === 0 && (
        <div className="bg-white rounded-2xl p-10 border border-slate-200 text-center space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center mx-auto">
            <FileSpreadsheet className="w-7 h-7" />
          </div>
          <div className="max-w-md mx-auto">
            <h3 className="text-base font-bold text-slate-900">
              {activeFolder ? `Carpeta "${activeFolder.name}" vacía` : 'Sube o crea archivos aquí'}
            </h3>
            <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
              Arrastra tus archivos Excel (.xlsx, .xls, .csv), PDF, Word, imágenes o manuales técnicos. Se guardan permanentemente en PostgreSQL con formato original y autoguardado al instante.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={onTriggerUpload}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors cursor-pointer"
            >
              <Upload className="w-4 h-4" />
              <span>Subir Archivo desde Computador</span>
            </button>
            {onTriggerCreateExcel && (
              <button
                type="button"
                onClick={onTriggerCreateExcel}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer"
              >
                <FilePlus2 className="w-4 h-4 text-emerald-400" />
                <span>Crear Nuevo Excel</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main High-Fidelity Universal Integrated Document Studio / Viewer Modal */}
      {isViewerModalOpen && currentDoc && (
        <div
          onClick={() => { void handleCloseViewerModal(); }}
          className="fixed inset-0 z-[2150] bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-1.5 sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className={`bg-white border border-slate-200 shadow-2xl overflow-hidden flex flex-col ${
              isFullscreen
                ? 'w-full h-full rounded-none sm:rounded-2xl'
                : 'w-full max-w-7xl max-h-[94vh] rounded-2xl'
            }`}
          >
            {/* Fixed Sticky Viewer Header Bar */}
            <div className="relative p-3 sm:p-4 border-b border-slate-200 bg-slate-50/95 backdrop-blur-sm flex flex-col xl:grid xl:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] xl:items-center gap-2.5 shrink-0 sticky top-0 z-20">
              <div className="min-w-0 flex items-start sm:items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => { void handleCloseViewerModal(); }}
                  title="Volver a la carpeta sin perder la posición"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-100 text-slate-800 border border-slate-200 text-xs font-bold cursor-pointer shrink-0 transition-colors"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Volver</span>
                </button>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h4 className="text-sm font-bold text-slate-900 truncate max-w-[60vw] sm:max-w-md">{currentDoc.name}</h4>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                      <Database className="w-3 h-3" />
                      <span>PostgreSQL</span>
                    </span>
                  </div>

                  <div className="flex items-center gap-2 text-[11px] text-slate-500 mt-0.5 flex-wrap tabular-nums">
                    <span className="flex items-center gap-1">
                      <User className="w-3 h-3 text-slate-400" />
                      <span>Por <strong>{currentDoc.uploadedBy}</strong></span>
                    </span>
                    <span>•</span>
                    {currentVisualType === 'spreadsheet' ? (
                      <>
                        <span>{currentDoc.sheets?.length || 1} {(currentDoc.sheets?.length || 1) === 1 ? 'Hoja' : 'Hojas'}</span>
                        <span>•</span>
                        <span>{currentDoc.totalRows || 0} Filas</span>
                        <span>•</span>
                        <span>Autoguardado activo</span>
                      </>
                    ) : (
                      <>
                        <span>{(currentDoc.originalExtension || currentDoc.type || 'Archivo').toUpperCase()}</span>
                        <span>•</span>
                        <span>{formatFileSize(currentDoc.sizeBytes)}</span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Centered Empty Space Status Pill (zero overlap / zero layout shift) */}
              <div className="pointer-events-none flex justify-center items-center xl:px-3 min-h-[26px]">
                <SaveStatusBadge subscribe={subscribeSaveStatus} initialStatus={saveStatusRef.current} />
              </div>

              {/* Document Controls + Explicit Manual Download Button */}
              <div className="flex items-center xl:justify-end gap-1.5 sm:gap-2 flex-wrap no-print">
                {currentVisualType === 'spreadsheet' && (
                  <>
                    <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden shrink-0" title="Zoom de la hoja de cálculo (50% a 200%)">
                      <button
                        type="button"
                        onClick={() => applySheetZoom(sheetZoom - 0.1)}
                        disabled={sheetZoom <= 0.5}
                        className="px-2 py-1.5 hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer disabled:cursor-not-allowed"
                        title="Alejar zoom"
                      >
                        <ZoomOut className="w-3.5 h-3.5" />
                      </button>
                      <select
                        value={Math.round(sheetZoom * 100)}
                        onChange={(e) => applySheetZoom((parseInt(e.target.value, 10) || 100) / 100)}
                        aria-label="Porcentaje de zoom"
                        className="px-1.5 py-1.5 text-[11px] font-bold text-slate-800 bg-white hover:bg-slate-50 border-x border-slate-200 tabular-nums cursor-pointer focus:outline-none"
                      >
                        {[50, 75, 90, 100, 125, 150, 175, 200].map((pct) => (
                          <option key={pct} value={pct}>
                            {pct}%
                          </option>
                        ))}
                        {![50, 75, 90, 100, 125, 150, 175, 200].includes(Math.round(sheetZoom * 100)) && (
                          <option value={Math.round(sheetZoom * 100)}>
                            {Math.round(sheetZoom * 100)}%
                          </option>
                        )}
                      </select>
                      <button
                        type="button"
                        onClick={() => applySheetZoom(sheetZoom + 0.1)}
                        disabled={sheetZoom >= 2}
                        className="px-2 py-1.5 hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer disabled:cursor-not-allowed"
                        title="Acercar zoom"
                      >
                        <ZoomIn className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={autoCenterEnabled}
                      onClick={toggleAutoCenter}
                      title="Cuando está activo, todo texto nuevo que escribas o pegues se centrará automáticamente"
                      className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        autoCenterEnabled
                          ? 'bg-emerald-50 border-emerald-400 text-emerald-800'
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <AlignCenter className={`w-3.5 h-3.5 ${autoCenterEnabled ? 'text-emerald-600' : 'text-slate-500'}`} />
                      <span>Auto-centrar</span>
                      <span
                        className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                          autoCenterEnabled ? 'bg-emerald-600' : 'bg-slate-300'
                        }`}
                      >
                        <span
                          className={`inline-block h-3 w-3 transform rounded-full bg-white transition-transform ${
                            autoCenterEnabled ? 'translate-x-3.5' : 'translate-x-0.5'
                          }`}
                        />
                      </span>
                    </button>
                  </>
                )}

                {(currentVisualType === 'image' ||
                  currentVisualType === 'svg' ||
                  currentVisualType === 'word' ||
                  currentVisualType === 'text') && (
                  <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden shrink-0">
                    <button
                      type="button"
                      onClick={() => setMediaZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                      className="px-2 py-1.5 hover:bg-slate-100 text-slate-700 cursor-pointer"
                      title="Alejar zoom"
                    >
                      <ZoomOut className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMediaZoom(1);
                        setMediaRotation(0);
                      }}
                      className="px-2 py-1.5 text-[11px] font-bold text-slate-800 hover:bg-slate-100 border-x border-slate-200 tabular-nums cursor-pointer"
                      title="Restablecer zoom al 100%"
                    >
                      {Math.round(mediaZoom * 100)}%
                    </button>
                    <button
                      type="button"
                      onClick={() => setMediaZoom((z) => Math.min(3, Number((z + 0.15).toFixed(2))))}
                      className="px-2 py-1.5 hover:bg-slate-100 text-slate-700 cursor-pointer"
                      title="Acercar zoom"
                    >
                      <ZoomIn className="w-3.5 h-3.5" />
                    </button>
                    {(currentVisualType === 'image' || currentVisualType === 'svg') && (
                      <>
                        <button
                          type="button"
                          onClick={() => setMediaRotation((r) => (r + 90) % 360)}
                          className="px-2 py-1.5 hover:bg-slate-100 text-slate-700 border-l border-slate-200 flex items-center gap-1 text-[11px] font-semibold cursor-pointer"
                          title="Rotar 90°"
                        >
                          <RotateCw className="w-3.5 h-3.5" />
                          <span className="hidden sm:inline">Rotar</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMediaZoom(1);
                            setMediaRotation(0);
                          }}
                          className="px-2 py-1.5 hover:bg-slate-100 text-slate-700 border-l border-slate-200 flex items-center gap-1 text-[11px] font-semibold cursor-pointer"
                          title="Ajustar imagen a la pantalla"
                        >
                          <Scan className="w-3.5 h-3.5" />
                          <span className="hidden sm:inline">Ajustar</span>
                        </button>
                      </>
                    )}
                  </div>
                )}

                {currentVisualType !== 'other' &&
                  currentVisualType !== 'video' &&
                  currentVisualType !== 'audio' &&
                  currentVisualType !== 'pdf' && (
                  <button
                    type="button"
                    onClick={handlePrintDocument}
                    title="Imprimir documento conservando formato limpio"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Printer className="w-3.5 h-3.5 text-slate-600" />
                    <span>Imprimir</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => handleOpenInComputerExcel(currentDoc)}
                  title="Descargar"
                  aria-label="Descargar"
                  className="p-1.5 rounded-lg text-slate-600 hover:text-emerald-700 hover:bg-emerald-50 border border-slate-200 bg-white transition-colors cursor-pointer shrink-0"
                >
                  <Download className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => setIsFullscreen(!isFullscreen)}
                  title={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
                  className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-200/80 border border-slate-200 bg-white cursor-pointer"
                >
                  {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                </button>

                <button
                  type="button"
                  onClick={() => { void handleCloseViewerModal(); }}
                  title="Cerrar visor interno"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-slate-700 hover:text-rose-700 hover:bg-rose-50 border border-slate-200 hover:border-rose-200 bg-white text-xs font-bold cursor-pointer transition-colors"
                >
                  <X className="w-4 h-4" />
                  <span className="hidden sm:inline">Cerrar</span>
                </button>
              </div>
            </div>

            {/* Interactive Renderer by File Type (100% Inside the App, Zero Forced Downloads) */}
            {currentVisualType === 'spreadsheet' ? (
              <div
                ref={editorContainerRef}
                onInputCapture={handleEditorInputCapture}
                onBlurCapture={handleEditorBlurCapture}
                onContextMenuCapture={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (
                    target &&
                    (target.tagName === 'IMG' ||
                      Boolean(target.closest('#luckysheet-image-showBoxs, .luckysheet-modal-dialog-image, #luckysheet-modal-dialog-activeImage')))
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                onDragStartCapture={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (
                    target &&
                    (target.tagName === 'IMG' ||
                      Boolean(target.closest('#luckysheet-image-showBoxs, .luckysheet-modal-dialog-image, #luckysheet-modal-dialog-activeImage')))
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                onMouseDownCapture={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (
                    target &&
                    (target.tagName === 'IMG' ||
                      Boolean(target.closest('#luckysheet-image-showBoxs, .luckysheet-modal-dialog-image, #luckysheet-modal-dialog-activeImage')))
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                className={`w-full relative z-0 isolate overflow-hidden bg-white excel-precision-scroll ${
                  isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[460px]'
                }`}
              >
                {!isHydratingDoc && workbookSessionKey && workbookSeedSheets.length > 0 ? (
                  <MemoizedFortuneWorkbook
                    workbookRef={workbookRef}
                    sessionKey={workbookSessionKey}
                    seedSheets={workbookSeedSheets}
                    hooks={workbookHooks}
                    onOp={handleFortuneSheetOp}
                    onChange={handleFortuneSheetChange}
                  />
                ) : (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
                    <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
                    <span>{isHydratingDoc ? 'Cargando hoja de cálculo desde PostgreSQL...' : 'Cargando hoja de cálculo...'}</span>
                  </div>
                )}
              </div>
            ) : currentVisualType === 'pdf' ? (
              <PdfCanvasViewer
                docId={currentDoc.id}
                storedFileId={currentDoc.storedFileId}
                updatedAt={currentDoc.updatedAt}
                rawBase64={currentDoc.rawBase64}
                viewUrl={inlineDocumentViewUrl || undefined}
                fileName={currentDoc.name}
                isFullscreen={isFullscreen}
                onReplaceMissingFile={handleReplaceMissingBinary}
              />
            ) : missingBinaryError ? (
              <div
                className={`w-full bg-slate-50 flex flex-col items-center justify-center p-6 text-center gap-3 ${
                  isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[420px]'
                }`}
              >
                <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center">
                  <AlertCircle className="w-6 h-6 text-rose-500" />
                </div>
                <div className="space-y-1 max-w-md">
                  <h4 className="text-sm font-bold text-slate-900 break-words">{currentDoc.name}</h4>
                  <p className="text-xs font-semibold text-rose-700">{missingBinaryError}</p>
                  <p className="text-[11px] text-slate-500">
                    Puedes volver a subir el archivo para restaurarlo permanentemente en PostgreSQL.
                  </p>
                </div>
                <input
                  ref={replaceBinaryInputRef}
                  type="file"
                  className="hidden"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) await handleReplaceMissingBinary(f);
                  }}
                />
                <button
                  type="button"
                  disabled={isReplacingBinary}
                  onClick={() => replaceBinaryInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold shadow-sm cursor-pointer transition-colors"
                >
                  {isReplacingBinary ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                  <span>{isReplacingBinary ? 'Guardando reemplazo...' : 'Reemplazar archivo'}</span>
                </button>
              </div>
            ) : currentVisualType === 'image' ? (
              <div
                onTouchStart={(e) => {
                  if (e.touches.length === 2) {
                    const dx = e.touches[0].clientX - e.touches[1].clientX;
                    const dy = e.touches[0].clientY - e.touches[1].clientY;
                    pinchStartDistRef.current = Math.hypot(dx, dy);
                    pinchStartZoomRef.current = mediaZoom;
                  }
                }}
                onTouchMove={(e) => {
                  if (e.touches.length === 2 && pinchStartDistRef.current) {
                    const dx = e.touches[0].clientX - e.touches[1].clientX;
                    const dy = e.touches[0].clientY - e.touches[1].clientY;
                    const dist = Math.hypot(dx, dy);
                    const nextZoom = Math.max(0.5, Math.min(3, pinchStartZoomRef.current * (dist / pinchStartDistRef.current)));
                    setMediaZoom(Number(nextZoom.toFixed(2)));
                  }
                }}
                onTouchEnd={() => {
                  pinchStartDistRef.current = null;
                }}
                className={`w-full bg-slate-900/95 flex items-center justify-center p-4 overflow-auto overscroll-contain excel-precision-scroll ${
                  isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[440px]'
                }`}
              >
                {previewBlobUrl || inlineDocumentViewUrl ? (
                  <img
                    src={previewBlobUrl || inlineDocumentViewUrl || ''}
                    alt={currentDoc.name}
                    style={{
                      transform: `scale(${mediaZoom}) rotate(${mediaRotation}deg)`,
                      transformOrigin: 'center center'
                    }}
                    className="max-w-full max-h-full object-contain rounded-xl shadow-lg bg-white transition-transform duration-150"
                  />
                ) : (
                  <div className="flex flex-col items-center gap-2 text-xs text-slate-300">
                    <Loader2 className="w-6 h-6 animate-spin text-emerald-400" />
                    <span>Cargando imagen desde PostgreSQL...</span>
                  </div>
                )}
              </div>
            ) : currentVisualType === 'svg' ? (
              <div
                className={`w-full bg-slate-100 flex items-center justify-center p-6 overflow-auto overscroll-contain excel-precision-scroll ${
                  isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[440px]'
                }`}
              >
                {svgSanitizedHtml ? (
                  <div
                    style={{
                      transform: `scale(${mediaZoom}) rotate(${mediaRotation}deg)`,
                      transformOrigin: 'center center'
                    }}
                    className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm max-w-full overflow-auto [&_svg]:max-w-full [&_svg]:h-auto transition-transform duration-150"
                    dangerouslySetInnerHTML={{ __html: svgSanitizedHtml }}
                  />
                ) : (
                  <div className="flex flex-col items-center gap-2 text-xs text-slate-500">
                    <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
                    <span>Cargando gráfico vectorial SVG...</span>
                  </div>
                )}
              </div>
            ) : currentVisualType === 'video' ? (
              <div
                className={`w-full bg-slate-950 flex flex-col items-center justify-center p-4 overflow-auto ${
                  isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[440px]'
                }`}
              >
                {previewBlobUrl || inlineDocumentViewUrl ? (
                  <video
                    key={currentDoc.id}
                    src={previewBlobUrl || inlineDocumentViewUrl || ''}
                    controls
                    playsInline
                    preload="metadata"
                    className="max-w-full max-h-full rounded-xl shadow-2xl border border-slate-800 bg-black"
                  >
                    Tu navegador no soporta la reproducción directa de este video.
                  </video>
                ) : (
                  <div className="flex flex-col items-center gap-2 text-xs text-slate-300">
                    <Loader2 className="w-6 h-6 animate-spin text-emerald-400" />
                    <span>Preparando video...</span>
                  </div>
                )}
              </div>
            ) : currentVisualType === 'audio' ? (
              <div className="p-8 sm:p-12 bg-slate-50 flex flex-col items-center justify-center gap-5 min-h-[320px]">
                <div className="w-16 h-16 rounded-2xl bg-cyan-100 border border-cyan-200 text-cyan-700 flex items-center justify-center shadow-sm">
                  <Music className="w-8 h-8" />
                </div>
                <div className="text-center space-y-1 max-w-md">
                  <h4 className="text-sm font-bold text-slate-900 break-words">{currentDoc.name}</h4>
                  <p className="text-xs text-slate-500">
                    {formatFileSize(currentDoc.sizeBytes)} • Reproducción interna sin descargas
                  </p>
                </div>
                {previewBlobUrl || inlineDocumentViewUrl ? (
                  <audio
                    key={currentDoc.id}
                    src={previewBlobUrl || inlineDocumentViewUrl || ''}
                    controls
                    preload="metadata"
                    className="w-full max-w-lg"
                  >
                    Tu navegador no soporta la reproducción directa de este audio.
                  </audio>
                ) : (
                  <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
                )}
              </div>
            ) : currentVisualType === 'word' ? (
              <div className={`w-full bg-slate-100 overflow-auto overscroll-contain p-3 sm:p-6 excel-precision-scroll ${isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[460px]'}`}>
                <div ref={docxStyleRef} className="hidden" />
                {(isHydratingDoc || isDecodingPreview) && !docxRenderedOk && !docxHtml && structuredPreviewSections.length === 0 && (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
                    <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
                    <span>Renderizando documento Word desde PostgreSQL...</span>
                  </div>
                )}
                <div
                  ref={docxBodyRef}
                  style={{
                    transform: mediaZoom !== 1 ? `scale(${mediaZoom})` : undefined,
                    transformOrigin: 'top center'
                  }}
                  className={`docx-preview-host ${docxRenderedOk ? 'block' : 'hidden'}`}
                />
                {!docxRenderedOk && docxHtml && (
                  <div
                    style={{ fontSize: `${Math.round(14 * mediaZoom)}px` }}
                    className="max-w-4xl mx-auto bg-white rounded-xl border border-slate-200 shadow-sm p-6 sm:p-10 text-slate-800 leading-relaxed space-y-3 [&_h1]:text-xl [&_h1]:font-bold [&_h2]:text-lg [&_h2]:font-bold [&_h3]:text-base [&_h3]:font-semibold [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-slate-300 [&_td]:p-2 [&_th]:border [&_th]:border-slate-300 [&_th]:bg-slate-100 [&_th]:p-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5"
                  >
                    <div dangerouslySetInnerHTML={{ __html: docxHtml }} />
                  </div>
                )}
                {!docxRenderedOk && !docxHtml && structuredPreviewSections.length > 0 && (
                  <div className="max-w-4xl mx-auto space-y-3">
                    {structuredPreviewSections.map((sec, idx) => (
                      <div key={idx} className="bg-white rounded-xl border border-slate-200 shadow-xs p-4 sm:p-5">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-blue-700 mb-1">{sec.title}</div>
                        <p className="text-xs sm:text-sm text-slate-800 whitespace-pre-wrap leading-relaxed">{sec.body}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : currentVisualType === 'text' ? (
              <div className={`w-full bg-slate-900 text-slate-100 overflow-auto overscroll-contain p-5 excel-precision-scroll ${isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[460px]'}`}>
                {isHydratingDoc || isDecodingPreview ? (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-slate-300">
                    <Loader2 className="w-5 h-5 animate-spin text-emerald-400" />
                    <span>Cargando contenido de texto desde PostgreSQL...</span>
                  </div>
                ) : (
                  <pre
                    style={{ fontSize: `${Math.round(12 * mediaZoom)}px` }}
                    className="whitespace-pre-wrap break-words font-mono leading-relaxed text-slate-100"
                  >
                    {textPreviewContent || '(Archivo vacío)'}
                  </pre>
                )}
              </div>
            ) : (
              <div className={`w-full bg-slate-100 overflow-auto overscroll-contain p-4 sm:p-6 excel-precision-scroll ${isFullscreen ? 'flex-1 min-h-[75vh]' : 'h-[72vh] min-h-[440px]'}`}>
                {isHydratingDoc || isDecodingPreview ? (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
                    <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
                    <span>Abriendo vista interna del archivo desde PostgreSQL...</span>
                  </div>
                ) : (
                  <div className="max-w-4xl mx-auto space-y-3">
                    <div className="bg-white rounded-2xl border border-slate-200 p-4 flex items-center gap-3 shadow-xs">
                      <div className="w-10 h-10 rounded-xl bg-blue-50 border border-blue-200 text-blue-600 flex items-center justify-center shrink-0">
                        <FileIcon className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <h4 className="text-sm font-bold text-slate-900 truncate">{currentDoc.name}</h4>
                        <p className="text-[11px] text-slate-500">
                          {currentDoc.mimeType || (currentDoc.originalExtension || 'Documento').toUpperCase()} • {formatFileSize(currentDoc.sizeBytes)} • Subido por {currentDoc.uploadedBy}
                        </p>
                      </div>
                    </div>
                    {structuredPreviewSections.map((sec, idx) => (
                      <div key={idx} className="bg-white rounded-2xl border border-slate-200 p-4 sm:p-5 shadow-xs space-y-1.5">
                        <h5 className="text-xs font-bold uppercase tracking-wider text-emerald-700">{sec.title}</h5>
                        <p className="text-xs sm:text-sm text-slate-700 whitespace-pre-wrap break-words leading-relaxed font-sans">
                          {sec.body}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <DoubleConfirmDeleteModal
        isOpen={Boolean(pendingDeleteAction && strictCanDelete)}
        onClose={() => setPendingDeleteAction(null)}
        onConfirm={async () => {
          if (!pendingDeleteAction || !strictCanDelete) return;
          if (pendingDeleteAction.kind === 'document') {
            await onDeleteDocument(pendingDeleteAction.id);
          } else if (pendingDeleteAction.kind === 'folder') {
            await onDeleteFolder(pendingDeleteAction.id);
          } else if (pendingDeleteAction.kind === 'clear_all' && onClearAllDocuments) {
            await onClearAllDocuments();
          }
          setPendingDeleteAction(null);
        }}
        title={
          pendingDeleteAction?.kind === 'clear_all'
            ? '¿Vaciar todos los archivos guardados?'
            : pendingDeleteAction?.kind === 'folder'
            ? '¿Eliminar carpeta permanentemente?'
            : '¿Eliminar archivo permanentemente?'
        }
        itemName={
          pendingDeleteAction?.kind === 'clear_all'
            ? `${pendingDeleteAction.count} archivos en Hojas de Vida`
            : pendingDeleteAction?.name
        }
        description={
          pendingDeleteAction?.kind === 'folder'
            ? `Sus subcarpetas y archivos pasarán a ${pendingDeleteAction.targetDest} sin borrarse.`
            : 'Esta acción eliminará definitivamente el registro y su binario asociado en PostgreSQL.'
        }
        confirmLabel={
          pendingDeleteAction?.kind === 'clear_all'
            ? 'Vaciar definitivamente'
            : pendingDeleteAction?.kind === 'folder'
            ? 'Eliminar carpeta'
            : 'Eliminar archivo'
        }
      />

      <PrintableDocumentOverlay payload={printPayload} />
    </div>
  );
};
