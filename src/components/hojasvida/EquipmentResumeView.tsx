import React, { useState, useRef, useMemo } from 'react';
import { useMaintenance } from '../../context/MaintenanceContext';
import {
  UploadedDocument,
  DocumentFolder
} from '../../types';
import {
  FileSpreadsheet,
  Upload,
  ShieldCheck,
  FileText,
  Check,
  X,
  AlertCircle,
  Table,
  FilePlus2,
  FolderOpen,
  Loader2
} from 'lucide-react';
import { OriginalDocumentViewer } from './OriginalDocumentViewer';
import {
  parseUniversalFileToUploadedDocument,
  createExcelDocumentFromTemplate,
  ExcelTemplateType
} from '../../utils/excelEngine';

export const EquipmentResumeView: React.FC = () => {
  const {
    uploadedDocuments,
    addUploadedDocument,
    updateUploadedDocument,
    moveUploadedDocument,
    deleteUploadedDocument,
    clearAllUploadedDocuments,
    documentFolders,
    createDocumentFolder,
    updateDocumentFolder,
    deleteDocumentFolder,
    isAdmin,
    currentUser,
    notify,
    canDeleteRecords
  } = useMaintenance();

  const [activeDocId, setActiveDocId] = useState<string>('');
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [viewerOpenTick, setViewerOpenTick] = useState<number>(0);

  const handleCreateFolder = async (name: string, color?: string, description?: string, parentFolderId?: string | null) => {
    return await createDocumentFolder(name, color, description, parentFolderId ?? null);
  };

  const handleDeleteFolder = async (folderId: string) => {
    if (activeFolderId === folderId) {
      const deleted = documentFolders.find(f => f.id === folderId);
      setActiveFolderId(deleted?.parentFolderId || null);
    }
    deleteDocumentFolder(folderId);
  };

  const flattenedFolderOptions = useMemo(() => {
    const folderMap = new Map(documentFolders.map(f => [f.id, f]));
    const getParent = (f: DocumentFolder) =>
      f.parentFolderId && f.parentFolderId !== f.id && folderMap.has(f.parentFolderId) ? f.parentFolderId : null;
    const list: { id: string; label: string }[] = [];
    const visited = new Set<string>();
    const walk = (parentId: string | null, depth: number) => {
      for (const f of documentFolders) {
        if (getParent(f) === parentId && !visited.has(f.id)) {
          visited.add(f.id);
          const prefix = depth > 0 ? `${'— '.repeat(depth)}📁 ` : '📁 ';
          list.push({ id: f.id, label: `${prefix}${f.name}` });
          walk(f.id, depth + 1);
        }
      }
    };
    walk(null, 0);
    for (const f of documentFolders) {
      if (!visited.has(f.id)) {
        list.push({ id: f.id, label: `📁 ${f.name}` });
      }
    }
    return list;
  }, [documentFolders]);

  // Modals
  const [isExcelModalOpen, setIsExcelModalOpen] = useState(false);
  const [isCreateExcelModalOpen, setIsCreateExcelModalOpen] = useState(false);

  // Excel Import & Document Extraction State
  const [excelFileName, setExcelFileName] = useState<string>('');
  const [parsedUploadedDocs, setParsedUploadedDocs] = useState<Omit<UploadedDocument, 'id'>[]>([]);
  const [selectedRawFiles, setSelectedRawFiles] = useState<File[]>([]);
  const [previewSheetIdx, setPreviewSheetIdx] = useState<number>(0);
  const [uploadTargetFolderId, setUploadTargetFolderId] = useState<string>('');
  const [isParsingExcel, setIsParsingExcel] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number; fileName: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Create New Excel Template State
  const [newExcelFileName, setNewExcelFileName] = useState('');
  const [newExcelTemplate, setNewExcelTemplate] = useState<ExcelTemplateType>('hoja_vida_equipo');
  const [newExcelFolderId, setNewExcelFolderId] = useState<string>('');
  const [isCreatingExcelDoc, setIsCreatingExcelDoc] = useState(false);

  const naturalCollator = useMemo(() => new Intl.Collator('es', { numeric: true, sensitivity: 'base' }), []);

  const getNextSortOrderForFolder = (targetFolderId?: string): number => {
    const normalizedTarget = targetFolderId || '';
    let maxOrder = 0;
    let folderCount = 0;
    for (const d of uploadedDocuments) {
      const dFolder = d.folderId || '';
      if (dFolder === normalizedTarget) {
        folderCount += 1;
        if (typeof d.sortOrder === 'number' && Number.isFinite(d.sortOrder) && d.sortOrder > maxOrder) {
          maxOrder = d.sortOrder;
        }
      }
    }
    return Math.max(maxOrder, folderCount) + 1;
  };

  const uploadSingleWithRetry = async (
    docItem: Omit<UploadedDocument, 'id'>,
    rawFile?: File | Blob,
    maxRetries: number = 2
  ): Promise<UploadedDocument> => {
    let lastErr: any;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await addUploadedDocument(docItem, { silent: true, rawFile });
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || '').toLowerCase();
        const isNonRetryable = msg.includes('vacío') || msg.includes('150 mb') || msg.includes('corrupto');
        if (isNonRetryable || attempt === maxRetries) break;
        await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
      }
    }
    throw lastErr;
  };

  // Parse one or multiple files preserving natural numeric order (1, 2, ... 10, 11)
  const processSelectedExcelFiles = async (files: File[]) => {
    if (!files || files.length === 0) return;
    setImportError(null);
    setIsParsingExcel(true);
    const orderedFiles = [...files].sort((a, b) => naturalCollator.compare(a.name, b.name));
    setExcelFileName(orderedFiles.length === 1 ? orderedFiles[0].name : `${orderedFiles.length} archivos seleccionados`);

    try {
      const uploader = currentUser?.displayName || (isAdmin ? 'Administrador' : 'Equipo Mantenimiento');
      const targetFolder = uploadTargetFolderId || activeFolderId || undefined;
      const parsedList = await Promise.all(
        orderedFiles.map((file) => parseUniversalFileToUploadedDocument(file, uploader, targetFolder, { skipBase64: true }))
      );

      setSelectedRawFiles(orderedFiles);
      setParsedUploadedDocs(parsedList);
      setPreviewSheetIdx(0);
    } catch (err: any) {
      console.error('Error parsing file:', err);
      setImportError(err?.message || 'Error al procesar el archivo seleccionado.');
    } finally {
      setIsParsingExcel(false);
    }
  };

  const handleExcelFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;
    await processSelectedExcelFiles(files);
  };

  // Controlled sequential drag-and-drop upload with natural order, persistent sortOrder & retries
  const handleQuickUploadFiles = async (files: File[]) => {
    if (!files || files.length === 0) return;
    const orderedFiles = [...files].sort((a, b) => naturalCollator.compare(a.name, b.name));
    const uploader = currentUser?.displayName || (isAdmin ? 'Administrador' : 'Equipo Mantenimiento');
    const targetFolder = activeFolderId || undefined;
    const startOrder = getNextSortOrderForFolder(targetFolder);
    const savedDocs: UploadedDocument[] = [];
    const failedNames: string[] = [];

    try {
      for (let i = 0; i < orderedFiles.length; i++) {
        const file = orderedFiles[i];
        setBatchProgress({ current: i + 1, total: orderedFiles.length, fileName: file.name });
        try {
          const parsed = await parseUniversalFileToUploadedDocument(file, uploader, targetFolder, { skipBase64: true });
          const saved = await uploadSingleWithRetry(
            { ...parsed, folderId: targetFolder, sortOrder: startOrder + i },
            file,
            2
          );
          savedDocs.push(saved);
        } catch (err: any) {
          console.error(`Error uploading ${file.name}:`, err);
          failedNames.push(file.name);
        }
      }
      if (savedDocs.length === 1 && savedDocs[0]?.id && failedNames.length === 0) {
        setActiveDocId(savedDocs[0].id);
        setViewerOpenTick((t) => t + 1);
      }
      if (failedNames.length === 0) {
        notify(`✅ ${savedDocs.length === 1 ? 'Archivo guardado en PostgreSQL' : `${savedDocs.length} archivos guardados en orden en PostgreSQL`}`);
      } else {
        notify(`⚠️ Guardados ${savedDocs.length} de ${orderedFiles.length}. Fallaron: ${failedNames.slice(0, 3).join(', ')}`);
      }
    } finally {
      setBatchProgress(null);
    }
  };

  // Confirm File Import and Save Documents sequentially with persistent sortOrder & retries
  const handleConfirmExcelImport = async () => {
    if (parsedUploadedDocs.length === 0) {
      notify('Por favor selecciona al menos un archivo');
      return;
    }

    setIsImporting(true);
    setImportError(null);
    const targetFolderId = uploadTargetFolderId || undefined;
    const startOrder = getNextSortOrderForFolder(targetFolderId);
    const docsSnapshot = [...parsedUploadedDocs];
    const filesSnapshot = [...selectedRawFiles];
    const savedDocs: UploadedDocument[] = [];
    const failedItems: string[] = [];

    try {
      for (let i = 0; i < docsSnapshot.length; i++) {
        const docItem = docsSnapshot[i];
        setBatchProgress({ current: i + 1, total: docsSnapshot.length, fileName: docItem.name });
        try {
          const saved = await uploadSingleWithRetry(
            {
              ...docItem,
              folderId: targetFolderId,
              sortOrder: startOrder + i
            },
            filesSnapshot[i],
            2
          );
          savedDocs.push(saved);
        } catch (err: any) {
          console.error(`Error uploading ${docItem.name}:`, err);
          failedItems.push(`${docItem.name} (${err?.message || 'error'})`);
        }
      }

      if (savedDocs.length > 0) {
        setActiveFolderId(targetFolderId || activeFolderId || null);
      }

      if (failedItems.length > 0) {
        setImportError(`Se guardaron ${savedDocs.length} de ${docsSnapshot.length} archivo(s). Pendientes con error: ${failedItems.slice(0, 3).join(' · ')}`);
        return;
      }

      const firstSaved = savedDocs[0];
      if (savedDocs.length === 1 && firstSaved?.id) {
        setActiveDocId(firstSaved.id);
        setViewerOpenTick((t) => t + 1);
      }

      setIsExcelModalOpen(false);
      setParsedUploadedDocs([]);
      setSelectedRawFiles([]);
      setExcelFileName('');
      notify(`✅ ${savedDocs.length === 1 ? 'Archivo guardado en PostgreSQL' : `${savedDocs.length} archivos guardados en orden en PostgreSQL`}`);
    } finally {
      setBatchProgress(null);
      setIsImporting(false);
    }
  };

  // Create New Excel Document from Template (strict PostgreSQL confirmation)
  const handleCreateNewExcelDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newExcelFileName.trim();
    if (!cleanName) {
      notify('Escribe un nombre para el nuevo archivo Excel');
      return;
    }

    setIsCreatingExcelDoc(true);
    try {
      const uploader = currentUser?.displayName || (isAdmin ? 'Administrador' : 'Equipo Mantenimiento');
      const targetFolder = newExcelFolderId || undefined;
      const newDocDraft = await createExcelDocumentFromTemplate(
        newExcelTemplate,
        cleanName,
        uploader,
        targetFolder
      );
      const savedDoc = await addUploadedDocument(newDocDraft, { silent: true });
      setActiveFolderId(targetFolder || null);
      setActiveDocId(savedDoc.id);
      setViewerOpenTick((t) => t + 1);
      setIsCreateExcelModalOpen(false);
      setNewExcelFileName('');
      notify('✅ Libro Excel creado y guardado en PostgreSQL');
    } catch (err: any) {
      console.error('Error creando libro Excel:', err);
      notify(`❌ ${err?.message || 'No se pudo crear el libro Excel en PostgreSQL'}`);
    } finally {
      setIsCreatingExcelDoc(false);
    }
  };

  return (
    <div className="space-y-6 pb-12">
      {/* HEADER PRINCIPAL */}
      <div className="bg-white rounded-2xl p-5 sm:p-6 border border-slate-200/90 shadow-xs flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center space-x-2.5">
            <div className="w-10 h-10 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-center text-blue-600 shadow-2xs">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-900 tracking-tight flex items-center space-x-2">
                <span>Hojas de Vida & Documentos</span>
                <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-800 border border-blue-200">
                  {uploadedDocuments.length} {uploadedDocuments.length === 1 ? 'Archivo' : 'Archivos'}
                </span>
              </h1>
              <p className="text-xs text-slate-500 mt-0.5">
                Archivero de carpetas, visor interno de documentos y editor Excel con guardado automático en PostgreSQL
              </p>
            </div>
          </div>
        </div>

        {/* BOTONES DE ACCIÓN RÁPIDA */}
        <div className="flex flex-wrap items-center gap-2.5 w-full md:w-auto">
          {/* Botón Importar Excel / Documento */}
          <button
            id="btn-import-excel-hdv"
            onClick={() => {
              setUploadTargetFolderId(activeFolderId || '');
              setParsedUploadedDocs([]);
              setExcelFileName('');
              setImportError(null);
              setIsExcelModalOpen(true);
            }}
            className="flex-1 sm:flex-none inline-flex items-center justify-center space-x-2 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all shadow-sm active:scale-98 bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
          >
            <Upload className="w-4 h-4" />
            <span>Subir Archivo / Excel</span>
          </button>

          {/* Botón Crear Nuevo Excel desde Plantilla */}
          <button
            type="button"
            onClick={() => {
              setNewExcelFolderId(activeFolderId || '');
              setNewExcelFileName('');
              setIsCreateExcelModalOpen(true);
            }}
            className="flex-1 sm:flex-none inline-flex items-center justify-center space-x-2 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all shadow-sm active:scale-98 bg-slate-900 hover:bg-slate-800 text-white cursor-pointer"
          >
            <FilePlus2 className="w-4 h-4 text-emerald-400" />
            <span>Crear Excel</span>
          </button>
        </div>
      </div>

      {/* ARCHIVERO Y VISOR INTERNO DE DOCUMENTOS */}
      <OriginalDocumentViewer
        documents={uploadedDocuments}
        activeDocId={activeDocId}
        viewerOpenTick={viewerOpenTick}
        onSelectDocument={(id) => setActiveDocId(id)}
        onUpdateDocument={async (doc, options) => {
          return await updateUploadedDocument(doc, options);
        }}
        onMoveDocument={moveUploadedDocument}
        onDeleteDocument={async (id) => {
          await deleteUploadedDocument(id);
        }}
        onClearAllDocuments={async () => {
          await clearAllUploadedDocuments();
        }}
        onTriggerUpload={() => {
          setUploadTargetFolderId(activeFolderId || '');
          setParsedUploadedDocs([]);
          setExcelFileName('');
          setImportError(null);
          setIsExcelModalOpen(true);
        }}
        onTriggerCreateExcel={() => {
          setNewExcelFolderId(activeFolderId || '');
          setNewExcelFileName('');
          setIsCreateExcelModalOpen(true);
        }}
        onQuickUploadFiles={handleQuickUploadFiles}
        folders={documentFolders}
        onCreateFolder={handleCreateFolder}
        onUpdateFolder={updateDocumentFolder}
        onDeleteFolder={handleDeleteFolder}
        activeFolderId={activeFolderId}
        onSelectFolder={setActiveFolderId}
        canDeleteRecords={canDeleteRecords}
      />

      {/* MODAL PARA IMPORTAR CUALQUIER ARCHIVO (EXCEL, PDF, WORD, IMÁGENES, ETC.) */}
      {isExcelModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70">
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden border border-slate-200">
            {/* Cabecera del Modal */}
            <div className="p-5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="flex items-center space-x-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-100 border border-emerald-200 flex items-center justify-center text-emerald-700">
                  <FileSpreadsheet className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    Subir Archivos desde el Computador
                  </h3>
                  <p className="text-xs text-slate-500">
                    Acepta Excel (.xlsx, .xls, .csv), PDF, Word, imágenes y cualquier formato conservando 100% los datos en PostgreSQL
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsExcelModalOpen(false);
                  setParsedUploadedDocs([]);
                  setSelectedRawFiles([]);
                  setExcelFileName('');
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Contenido del Modal */}
            <div className="p-6 overflow-y-auto space-y-5">
              {/* Selector de Carpeta Destino */}
              <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-800">
                  <FolderOpen className="w-4 h-4 text-amber-500 shrink-0" />
                  <span>Carpeta de Destino:</span>
                </div>
                <select
                  value={uploadTargetFolderId}
                  onChange={(e) => setUploadTargetFolderId(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 sm:min-w-[240px]"
                >
                  <option value="">Raíz del Archivero (Sin carpeta)</option>
                  {flattenedFolderOptions.map(opt => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </select>
              </div>

              {/* Zona de Arrastrar o Seleccionar Archivo(s) */}
              <div
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={async (e) => {
                  e.preventDefault();
                  const dropped = Array.from(e.dataTransfer.files || []);
                  if (dropped.length > 0) await processSelectedExcelFiles(dropped);
                }}
                className="border-2 border-dashed border-emerald-300 hover:border-emerald-500 bg-emerald-50/50 hover:bg-emerald-50/80 rounded-2xl p-6 sm:p-8 text-center cursor-pointer transition-all space-y-3"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="*/*"
                  multiple
                  onChange={handleExcelFileUpload}
                  className="hidden"
                />
                <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto shadow-xs">
                  {isParsingExcel ? <Loader2 className="w-6 h-6 animate-spin" /> : <Upload className="w-6 h-6" />}
                </div>
                <div>
                  <p className="text-sm font-bold text-slate-800">
                    {isParsingExcel
                      ? 'Procesando archivo y conservando formato original...'
                      : excelFileName
                      ? excelFileName
                      : 'Haz clic aquí o arrastra archivos (Excel, PDF, Word, Imágenes, etc.)'}
                  </p>
                  <p className="text-xs text-slate-500 mt-1">
                    Se guarda el archivo binario 100% intacto y los Excel se editan dentro de la aplicación con fidelidad total
                  </p>
                </div>
                {parsedUploadedDocs.length > 0 && (
                  <div className="inline-flex items-center space-x-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-600 text-white">
                    <Check className="w-3.5 h-3.5" />
                    <span>
                      {parsedUploadedDocs.length === 1
                        ? parsedUploadedDocs[0].sheets?.[0]?.rows?.length
                          ? `Listo: ${parsedUploadedDocs[0].sheets.length} hoja(s) • ${parsedUploadedDocs[0].totalRows} filas`
                          : `Listo: ${parsedUploadedDocs[0].name}`
                        : `${parsedUploadedDocs.length} archivos listos para guardar`}
                    </span>
                  </div>
                )}
              </div>

              {importError && (
                <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center space-x-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{importError}</span>
                </div>
              )}

              {/* Vista Previa */}
              {parsedUploadedDocs[0] && (
                parsedUploadedDocs[0].sheets?.[0]?.rows?.length ? (
                  <div className="space-y-3 border border-slate-200 rounded-2xl p-4 bg-slate-50/60">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center space-x-2">
                        <Table className="w-4 h-4 text-emerald-600" />
                        <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                          Vista Previa Exacta ({parsedUploadedDocs[0].name})
                        </h4>
                      </div>
                      <span className="text-xs text-emerald-700 font-semibold bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200 tabular-nums">
                        {parsedUploadedDocs[0].totalRows} filas • {parsedUploadedDocs[0].sheets.length} hoja(s)
                      </span>
                    </div>

                    {parsedUploadedDocs[0].sheets.length > 1 && (
                      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                        {parsedUploadedDocs[0].sheets.map((sh, sIdx) => {
                          const activeTab = Math.min(previewSheetIdx, parsedUploadedDocs[0].sheets.length - 1) === sIdx;
                          return (
                            <button
                              key={`${sh.name}-${sIdx}`}
                              type="button"
                              onClick={() => setPreviewSheetIdx(sIdx)}
                              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                activeTab
                                  ? 'bg-emerald-600 text-white border-emerald-600 shadow-2xs'
                                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                              }`}
                            >
                              {sh.tabColor && (
                                <span
                                  className="w-2 h-2 rounded-full shrink-0 border border-black/15"
                                  style={{ backgroundColor: sh.tabColor }}
                                />
                              )}
                              <span>{sh.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {(() => {
                      const activePreviewSheet =
                        parsedUploadedDocs[0].sheets[
                          Math.min(previewSheetIdx, Math.max(0, parsedUploadedDocs[0].sheets.length - 1))
                        ] || parsedUploadedDocs[0].sheets[0];
                      const previewRowCount = Math.min(8, activePreviewSheet.rows.length);
                      const previewColCount = Math.min(8, activePreviewSheet.headers.length);
                      const mergeOriginMap = new Map<string, { rowSpan: number; colSpan: number }>();
                      const coveredSet = new Set<string>();
                      for (const m of activePreviewSheet.merges || []) {
                        if (m.startRow >= previewRowCount || m.startCol >= previewColCount) continue;
                        const cappedEndRow = Math.min(m.endRow, previewRowCount - 1);
                        const cappedEndCol = Math.min(m.endCol, previewColCount - 1);
                        const rs = Math.max(1, cappedEndRow - m.startRow + 1);
                        const cs = Math.max(1, cappedEndCol - m.startCol + 1);
                        mergeOriginMap.set(`${m.startRow}-${m.startCol}`, { rowSpan: rs, colSpan: cs });
                        for (let r = m.startRow; r <= cappedEndRow; r++) {
                          for (let c = m.startCol; c <= cappedEndCol; c++) {
                            if (r !== m.startRow || c !== m.startCol) {
                              coveredSet.add(`${r}-${c}`);
                            }
                          }
                        }
                      }
                      return (
                        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white max-h-52">
                          <table className="min-w-full text-left text-[11px] border-collapse">
                            <tbody className="divide-y divide-slate-100 text-slate-700">
                              {activePreviewSheet.rows.slice(0, previewRowCount).map((row, rIdx) => (
                                <tr key={rIdx}>
                                  <td className="px-2 py-1 text-slate-400 border-r border-slate-200 bg-slate-50 font-mono text-[10px] w-8 text-center">
                                    {rIdx + 1}
                                  </td>
                                  {activePreviewSheet.headers.slice(0, previewColCount).map((_, cIdx) => {
                                    const coord = `${rIdx}-${cIdx}`;
                                    if (coveredSet.has(coord)) return null;
                                    const merge = mergeOriginMap.get(coord);
                                    const st = activePreviewSheet.cellStyles?.[coord];
                                    const disp = activePreviewSheet.cellDisplayValues?.[coord];
                                    return (
                                      <td
                                        key={cIdx}
                                        rowSpan={merge?.rowSpan}
                                        colSpan={merge?.colSpan}
                                        style={{
                                          backgroundColor: st?.bgColor || undefined,
                                          color: st?.textColor || undefined,
                                          fontWeight: st?.bold ? 700 : undefined,
                                          textAlign: st?.align || undefined
                                        }}
                                        className="px-2.5 py-1 border-r border-slate-200 truncate max-w-[160px]"
                                      >
                                        {disp !== undefined && disp !== '' ? disp : String(row[cIdx] ?? '')}
                                      </td>
                                    );
                                  })}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      );
                    })()}
                  </div>
                ) : (
                  <div className="border border-slate-200 rounded-2xl p-4 bg-slate-50/60 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <FileText className="w-5 h-5 text-blue-600 shrink-0" />
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-900 truncate">{parsedUploadedDocs[0].name}</p>
                        <p className="text-[11px] text-slate-500">
                          {(parsedUploadedDocs[0].originalExtension || parsedUploadedDocs[0].type || 'ARCHIVO').toUpperCase()} • {parsedUploadedDocs[0].mimeType || 'Binario original'}
                        </p>
                      </div>
                    </div>
                    <span className="text-[11px] font-semibold px-2.5 py-1 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200 shrink-0">
                      Archivo intacto listo
                    </span>
                  </div>
                )
              )}

              <div className="bg-emerald-50/80 p-3.5 rounded-xl border border-emerald-200 text-xs text-emerald-900 space-y-1">
                <p className="font-bold flex items-center space-x-1.5">
                  <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span>Respaldo Permanente en PostgreSQL:</span>
                </p>
                <p className="text-emerald-800">
                  Tus archivos y carpetas se guardan directamente en PostgreSQL sin perder formato, estilos ni archivos adjuntos al actualizar o reiniciar la aplicación.
                </p>
              </div>
            </div>

            {/* Pie del Modal */}
            <div className="p-4 border-t border-slate-200 flex items-center justify-between gap-3 bg-slate-50">
              <button
                type="button"
                onClick={() => {
                  setIsExcelModalOpen(false);
                  setParsedUploadedDocs([]);
                  setSelectedRawFiles([]);
                  setExcelFileName('');
                }}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
              >
                Cancelar
              </button>

              <button
                type="button"
                disabled={parsedUploadedDocs.length === 0 || isImporting || isParsingExcel}
                onClick={handleConfirmExcelImport}
                className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold shadow-sm transition-all flex items-center space-x-2 cursor-pointer"
              >
                {isImporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
                <span>
                  {isImporting
                    ? batchProgress
                      ? `Subiendo archivo ${batchProgress.current} de ${batchProgress.total}...`
                      : 'Guardando en PostgreSQL...'
                    : parsedUploadedDocs.length > 1
                    ? `Guardar ${parsedUploadedDocs.length} Archivos`
                    : 'Guardar Archivo Permanentemente'}
                </span>
              </button>
            </div>
            {batchProgress && (
              <div className="px-4 pb-3 bg-slate-50 border-t border-slate-100 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-700">
                  <span className="truncate pr-2">
                    Subiendo archivo {batchProgress.current} de {batchProgress.total}: {batchProgress.fileName}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {Math.round((batchProgress.current / batchProgress.total) * 100)}%
                  </span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-emerald-600 transition-all duration-200"
                    style={{ width: `${Math.round((batchProgress.current / batchProgress.total) * 100)}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {batchProgress && !isExcelModalOpen && (
        <div className="fixed bottom-4 right-4 z-[2400] w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-slate-200 bg-white shadow-xl p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-800">
            <span className="flex items-center gap-1.5 truncate">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 shrink-0" />
              <span className="truncate">
                Subiendo archivo {batchProgress.current} de {batchProgress.total}...
              </span>
            </span>
            <span className="shrink-0 text-[11px] tabular-nums text-slate-500">
              {Math.round((batchProgress.current / batchProgress.total) * 100)}%
            </span>
          </div>
          <p className="text-[11px] text-slate-500 truncate">{batchProgress.fileName}</p>
          <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
            <div
              className="h-full rounded-full bg-emerald-600 transition-all duration-200"
              style={{ width: `${Math.round((batchProgress.current / batchProgress.total) * 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* MODAL PARA CREAR UN LIBRO EXCEL NUEVO DESDE PLANTILLA */}
      {isCreateExcelModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden border border-slate-200">
            <div className="p-5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="flex items-center space-x-3">
                <div className="w-10 h-10 rounded-xl bg-slate-900 flex items-center justify-center text-emerald-400">
                  <FilePlus2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">Crear Nuevo Archivo Excel</h3>
                  <p className="text-xs text-slate-500">Se crea con formato profesional y se guarda en PostgreSQL</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateExcelModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateNewExcelDocument} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nombre del Archivo Excel *
                </label>
                <input
                  type="text"
                  required
                  value={newExcelFileName}
                  onChange={(e) => setNewExcelFileName(e.target.value)}
                  placeholder="Ej. Hoja_Vida_Chiller_01"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  autoFocus
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Plantilla Inicial
                </label>
                <div className="grid grid-cols-1 gap-2">
                  {[
                    {
                      id: 'hoja_vida_equipo' as ExcelTemplateType,
                      title: 'Hoja de Vida de Equipo (Completa con Colores)',
                      desc: 'Incluye Identificación, Especificaciones de Placa e Historial de Mantenimiento.'
                    },
                    {
                      id: 'control_mantenimiento' as ExcelTemplateType,
                      title: 'Control de Mantenimiento y Repuestos',
                      desc: 'Tabla estructurada por fecha, actividad, técnico, horas y costo.'
                    },
                    {
                      id: 'en_blanco' as ExcelTemplateType,
                      title: 'Libro Excel en Blanco (8 columnas × 15 filas)',
                      desc: 'Cuadrícula libre para diseñar y formatear desde cero.'
                    }
                  ].map(tpl => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setNewExcelTemplate(tpl.id)}
                      className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                        newExcelTemplate === tpl.id
                          ? 'border-emerald-500 bg-emerald-50/60 ring-1 ring-emerald-500/30'
                          : 'border-slate-200 hover:border-slate-300 bg-white'
                      }`}
                    >
                      <div className="text-xs font-bold text-slate-900">{tpl.title}</div>
                      <div className="text-[11px] text-slate-500 mt-0.5">{tpl.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Guardar en Carpeta
                </label>
                <select
                  value={newExcelFolderId}
                  onChange={(e) => setNewExcelFolderId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800"
                >
                  <option value="">Raíz del Archivero (Sin carpeta)</option>
                  {flattenedFolderOptions.map(opt => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setIsCreateExcelModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isCreatingExcelDoc || !newExcelFileName.trim()}
                  className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-2 cursor-pointer"
                >
                  {isCreatingExcelDoc ? <Loader2 className="w-4 h-4 animate-spin" /> : <FilePlus2 className="w-4 h-4" />}
                  <span>Crear y Abrir</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
};
