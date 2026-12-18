import React, { useState, useRef, useMemo } from 'react';
import {
  X,
  Building2,
  UserCheck,
  MapPin,
  Calendar,
  FileText,
  Image as ImageIcon,
  Paperclip,
  Download,
  Eye,
  Upload,
  Loader2,
  Trash2,
  Edit3,
  Check,
  ArrowRightLeft
} from 'lucide-react';
import type { ExternalVendorAttachment, ExternalVendorOrder, VendorOrderStatus } from '../../types';
import { UniversalFileViewerModal, UniversalViewerFile } from '../common/UniversalFileViewerModal';
import { DoubleConfirmDeleteModal } from '../common/DoubleConfirmDeleteModal';
import { compressImageFileForUpload } from '../../utils/imageCompression';
import { useMaintenance } from '../../context/MaintenanceContext';
import { isAdminUserRecord } from '../../utils/taskVisibility';

interface ProveedorDetailModalProps {
  order: ExternalVendorOrder | null;
  onClose: () => void;
  onUpdated: (order: ExternalVendorOrder) => void;
  onDeleted: (orderId: string) => void;
}

const STATUS_BADGE: Record<VendorOrderStatus, string> = {
  'Programado': 'bg-slate-100 text-slate-800 border-slate-300',
  'En proceso': 'bg-amber-50 text-amber-800 border-amber-300',
  'Finalizado': 'bg-emerald-50 text-emerald-800 border-emerald-300'
};

const formatFileSize = (bytes: number): string => {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

export const ProveedorDetailModal: React.FC<ProveedorDetailModalProps> = ({
  order,
  onClose,
  onUpdated,
  onDeleted
}) => {
  const { currentUser, isAdmin, notify } = useMaintenance();
  const isStrictAdmin = useMemo(
    () => (currentUser ? isAdminUserRecord(currentUser) : Boolean(isAdmin)),
    [currentUser, isAdmin]
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [viewerFile, setViewerFile] = useState<UniversalViewerFile | null>(null);
  const [viewerGallery, setViewerGallery] = useState<UniversalViewerFile[]>([]);
  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);
  const [isUploadingFiles, setIsUploadingFiles] = useState(false);

  // Edit details toggle
  const [isEditing, setIsEditing] = useState(false);
  const [editEmpresa, setEditEmpresa] = useState('');
  const [editTecnico, setEditTecnico] = useState('');
  const [editTitulo, setEditTitulo] = useState('');
  const [editDescripcion, setEditDescripcion] = useState('');
  const [editAreaEquipo, setEditAreaEquipo] = useState('');
  const [editFechaInicio, setEditFechaInicio] = useState('');
  const [editFechaFin, setEditFechaFin] = useState('');
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Admin-only double-confirmation delete
  const [deleteTargetOrder, setDeleteTargetOrder] = useState(false);
  const [deleteTargetAttachment, setDeleteTargetAttachment] = useState<ExternalVendorAttachment | null>(null);

  if (!order) return null;

  const photos = (order.adjuntos || []).filter((a) => a.esFoto);
  const docs = (order.adjuntos || []).filter((a) => !a.esFoto);

  const toViewerFile = (att: ExternalVendorAttachment): UniversalViewerFile => ({
    id: att.id,
    storedFileId: att.storedFileId || att.id,
    name: att.nombreArchivo,
    url: att.url,
    downloadUrl: att.downloadUrl,
    mimeType: att.tipoMime,
    sizeBytes: att.tamano,
    updatedAt: att.creadoEn
  });

  const openAttachmentViewer = (att: ExternalVendorAttachment) => {
    const targetGallery = att.esFoto ? photos.map(toViewerFile) : docs.map(toViewerFile);
    setViewerGallery(targetGallery);
    setViewerFile(toViewerFile(att));
  };

  const handleStatusChange = async (newEstado: VendorOrderStatus) => {
    if (isUpdatingStatus || newEstado === order.estado) return;
    setIsUpdatingStatus(true);
    try {
      const res = await fetch(`/api/proveedores/${encodeURIComponent(order.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(currentUser?.id ? { 'X-User-Id': currentUser.id } : {})
        },
        body: JSON.stringify({ estado: newEstado })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.orden) {
        throw new Error(data.error || 'No se pudo actualizar el estado');
      }
      onUpdated(data.orden);
      notify(`Estado actualizado a "${newEstado}"`);
    } catch (err: any) {
      notify(err?.message || 'Error al actualizar el estado');
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  const startEditing = () => {
    setEditEmpresa(order.empresa || '');
    setEditTecnico(order.tecnicoContacto || '');
    setEditTitulo(order.titulo || '');
    setEditDescripcion(order.descripcion || '');
    setEditAreaEquipo(order.areaEquipo || '');
    setEditFechaInicio(order.fechaInicio || '');
    setEditFechaFin(order.fechaFin || '');
    setIsEditing(true);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editEmpresa.trim() || !editTitulo.trim()) {
      notify('La empresa y el trabajo son obligatorios.');
      return;
    }
    setIsSavingEdit(true);
    try {
      const res = await fetch(`/api/proveedores/${encodeURIComponent(order.id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(currentUser?.id ? { 'X-User-Id': currentUser.id } : {})
        },
        body: JSON.stringify({
          empresa: editEmpresa.trim(),
          tecnicoContacto: editTecnico.trim(),
          titulo: editTitulo.trim(),
          descripcion: editDescripcion.trim(),
          areaEquipo: editAreaEquipo.trim(),
          fechaInicio: editFechaInicio.trim(),
          fechaFin: editFechaFin.trim()
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.orden) {
        throw new Error(data.error || 'Error guardando los cambios');
      }
      onUpdated(data.orden);
      setIsEditing(false);
      notify('Información de proveedor actualizada');
    } catch (err: any) {
      notify(err?.message || 'Error guardando los cambios');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleUploadAttachments = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    if (picked.length === 0) return;

    setIsUploadingFiles(true);
    try {
      const fd = new FormData();
      for (const file of picked) {
        const processed = file.type.startsWith('image/')
          ? await compressImageFileForUpload(file, { maxDimension: 1600, quality: 0.82 })
          : file;
        fd.append('files', processed, processed.name || file.name);
      }

      const res = await fetch(`/api/proveedores/${encodeURIComponent(order.id)}/adjuntos`, {
        method: 'POST',
        headers: {
          ...(currentUser?.id ? { 'X-User-Id': currentUser.id } : {})
        },
        body: fd
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.orden) {
        throw new Error(data.error || 'Error subiendo adjuntos');
      }
      onUpdated(data.orden);
      notify(`${picked.length} archivo(s) adjuntado(s) correctamente`);
    } catch (err: any) {
      notify(err?.message || 'Error al subir archivos');
    } finally {
      setIsUploadingFiles(false);
    }
  };

  const handleConfirmDeleteOrder = async () => {
    const res = await fetch(`/api/proveedores/${encodeURIComponent(order.id)}`, {
      method: 'DELETE',
      headers: {
        ...(currentUser?.id ? { 'X-User-Id': currentUser.id } : {})
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      notify(data.error || 'No se pudo eliminar el registro');
      return;
    }
    notify('Registro de proveedor eliminado');
    onDeleted(order.id);
    onClose();
  };

  const handleConfirmDeleteAttachment = async () => {
    if (!deleteTargetAttachment) return;
    const res = await fetch(
      `/api/proveedores/${encodeURIComponent(order.id)}/adjuntos/${encodeURIComponent(deleteTargetAttachment.id)}`,
      {
        method: 'DELETE',
        headers: {
          ...(currentUser?.id ? { 'X-User-Id': currentUser.id } : {})
        }
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.orden) {
      notify(data.error || 'No se pudo eliminar el adjunto');
      return;
    }
    onUpdated(data.orden);
    setDeleteTargetAttachment(null);
    notify('Archivo adjunto eliminado');
  };

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
        onClick={onClose}
      >
        <div
          className="bg-white rounded-2xl shadow-2xl max-w-3xl w-full max-h-[92vh] flex flex-col overflow-hidden border border-slate-200"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="px-5 py-4 bg-slate-900 text-white flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 mb-1">
                <span className="inline-flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                  <Building2 className="w-3.5 h-3.5" />
                  <span>{order.empresa}</span>
                </span>
                <span
                  className={`px-2 py-0.5 rounded-md text-[11px] font-bold border ${
                    STATUS_BADGE[order.estado] || STATUS_BADGE['Programado']
                  }`}
                >
                  {order.estado}
                </span>
                {order.tareaOrigenId && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-800 text-slate-300 border border-slate-700">
                    <ArrowRightLeft className="w-3 h-3 text-blue-400" />
                    <span>Migrada de tarea interna</span>
                  </span>
                )}
              </div>
              <h2 className="text-base sm:text-lg font-bold text-white truncate">{order.titulo}</h2>
              <p className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
                Registrado por {order.creadoPor || 'Equipo'} •{' '}
                {new Date(order.creadoEn).toLocaleDateString('es-CO')}
              </p>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {!isEditing && (
                <button
                  type="button"
                  onClick={startEditing}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-200 cursor-pointer"
                  title="Editar datos del proveedor"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Editar</span>
                </button>
              )}
              {isStrictAdmin && (
                <button
                  type="button"
                  onClick={() => setDeleteTargetOrder(true)}
                  className="p-2 rounded-lg bg-slate-800 hover:bg-rose-700 text-slate-300 hover:text-white cursor-pointer transition-colors"
                  title="Eliminar registro de proveedor (Solo Administrador)"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer"
                aria-label="Cerrar"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">
            {isEditing ? (
              <form onSubmit={handleSaveEdit} className="space-y-3 bg-slate-50 p-4 rounded-xl border border-slate-200">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                      Empresa / Proveedor *
                    </label>
                    <input
                      type="text"
                      value={editEmpresa}
                      onChange={(e) => setEditEmpresa(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                      Técnico o Contacto
                    </label>
                    <input
                      type="text"
                      value={editTecnico}
                      onChange={(e) => setEditTecnico(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                    Trabajo a Realizar / Título *
                  </label>
                  <input
                    type="text"
                    value={editTitulo}
                    onChange={(e) => setEditTitulo(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                    required
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                    Área / Equipo
                  </label>
                  <input
                    type="text"
                    value={editAreaEquipo}
                    onChange={(e) => setEditAreaEquipo(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                      Fecha de Inicio
                    </label>
                    <input
                      type="date"
                      value={editFechaInicio}
                      onChange={(e) => setEditFechaInicio(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                      Fecha de Fin / Entrega
                    </label>
                    <input
                      type="date"
                      value={editFechaFin}
                      onChange={(e) => setEditFechaFin(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                    Descripción / Alcance
                  </label>
                  <textarea
                    rows={3}
                    value={editDescripcion}
                    onChange={(e) => setEditDescripcion(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                  />
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsEditing(false)}
                    className="px-3 py-1.5 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-semibold cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={isSavingEdit}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                  >
                    {isSavingEdit ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                    <span>Guardar Cambios</span>
                  </button>
                </div>
              </form>
            ) : (
              <>
                {/* Estado rápido + Metadata Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <span className="text-[10px] font-bold uppercase text-slate-500 flex items-center gap-1 mb-1">
                      <UserCheck className="w-3 h-3 text-slate-500" />
                      <span>Técnico / Contacto</span>
                    </span>
                    <p className="text-xs font-semibold text-slate-900">
                      {order.tecnicoContacto || 'No especificado'}
                    </p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <span className="text-[10px] font-bold uppercase text-slate-500 flex items-center gap-1 mb-1">
                      <MapPin className="w-3 h-3 text-slate-500" />
                      <span>Área / Equipo</span>
                    </span>
                    <p className="text-xs font-semibold text-slate-900">
                      {order.areaEquipo || 'General'}
                    </p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <span className="text-[10px] font-bold uppercase text-slate-500 flex items-center gap-1 mb-1">
                      <Calendar className="w-3 h-3 text-slate-500" />
                      <span>Fechas</span>
                    </span>
                    <p className="text-xs font-semibold text-slate-900 tabular-nums">
                      {order.fechaInicio || '—'} → {order.fechaFin || '—'}
                    </p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <span className="text-[10px] font-bold uppercase text-slate-500 block mb-1">
                      Estado del Trabajo
                    </span>
                    <select
                      value={order.estado}
                      disabled={isUpdatingStatus}
                      onChange={(e) => handleStatusChange(e.target.value as VendorOrderStatus)}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer"
                    >
                      <option value="Programado">Programado</option>
                      <option value="En proceso">En proceso</option>
                      <option value="Finalizado">Finalizado</option>
                    </select>
                  </div>
                </div>

                {order.descripcion && (
                  <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                    <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
                      Descripción del Trabajo
                    </h4>
                    <p className="text-xs text-slate-800 whitespace-pre-wrap leading-relaxed">
                      {order.descripcion}
                    </p>
                  </div>
                )}
              </>
            )}

            {/* Adjuntar más archivos o fotos */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200">
              <div>
                <h4 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                  <Paperclip className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Evidencias y Documentos ({(order.adjuntos || []).length})</span>
                </h4>
                <p className="text-[11px] text-slate-500">
                  Toca cualquier archivo o foto para abrirlo en el visor interno sin salir de la aplicación.
                </p>
              </div>
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/*,application/pdf,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt"
                  className="hidden"
                  onChange={handleUploadAttachments}
                />
                <button
                  type="button"
                  disabled={isUploadingFiles}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold shadow-xs cursor-pointer"
                >
                  {isUploadingFiles ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5" />
                  )}
                  <span>{isUploadingFiles ? 'Subiendo...' : '+ Adjuntar fotos o archivos'}</span>
                </button>
              </div>
            </div>

            {/* Photos Grid */}
            {photos.length > 0 && (
              <div className="space-y-2">
                <span className="text-[11px] font-bold uppercase text-slate-500 flex items-center gap-1">
                  <ImageIcon className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Fotografías ({photos.length})</span>
                </span>
                <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-2.5">
                  {photos.map((photo) => (
                    <div
                      key={photo.id}
                      className="group relative aspect-square rounded-xl overflow-hidden border border-slate-200 bg-slate-100"
                    >
                      <button
                        type="button"
                        onClick={() => openAttachmentViewer(photo)}
                        className="w-full h-full block cursor-pointer"
                        title={`Ver ${photo.nombreArchivo}`}
                      >
                        <img
                          src={photo.thumbUrl || `${photo.url}?size=thumb`}
                          alt={photo.nombreArchivo}
                          loading="lazy"
                          decoding="async"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                        />
                      </button>
                      {isStrictAdmin && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteTargetAttachment(photo);
                          }}
                          className="absolute top-1.5 right-1.5 p-1 rounded-full bg-rose-600/90 hover:bg-rose-700 text-white opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                          title="Eliminar foto (Administrador)"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Documents List */}
            {docs.length > 0 && (
              <div className="space-y-2">
                <span className="text-[11px] font-bold uppercase text-slate-500 flex items-center gap-1">
                  <FileText className="w-3.5 h-3.5 text-blue-600" />
                  <span>Documentos Adjuntos ({docs.length})</span>
                </span>
                <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden bg-white">
                  {docs.map((doc) => (
                    <div
                      key={doc.id}
                      className="px-3.5 py-2.5 flex items-center justify-between gap-3 hover:bg-slate-50 transition-colors"
                    >
                      <button
                        type="button"
                        onClick={() => openAttachmentViewer(doc)}
                        className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <FileText className="w-4 h-4 text-slate-500 shrink-0" />
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-slate-900 truncate">{doc.nombreArchivo}</p>
                          <p className="text-[11px] text-slate-500 tabular-nums">
                            {formatFileSize(doc.tamano)}
                          </p>
                        </div>
                      </button>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => openAttachmentViewer(doc)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-bold cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Ver</span>
                        </button>
                        <a
                          href={doc.downloadUrl}
                          download={doc.nombreArchivo}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-bold"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span className="hidden sm:inline">Descargar</span>
                        </a>
                        {isStrictAdmin && (
                          <button
                            type="button"
                            onClick={() => setDeleteTargetAttachment(doc)}
                            className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 cursor-pointer"
                            title="Eliminar archivo (Administrador)"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(order.adjuntos || []).length === 0 && (
              <div className="p-6 rounded-xl border border-dashed border-slate-300 text-center text-xs text-slate-500">
                No hay archivos ni fotografías adjuntas todavía.
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Universal Viewer */}
      <UniversalFileViewerModal
        isOpen={Boolean(viewerFile)}
        onClose={() => setViewerFile(null)}
        file={viewerFile}
        gallery={viewerGallery}
        onSelectFile={(nextFile) => setViewerFile(nextFile)}
      />

      {/* Double confirm delete order */}
      <DoubleConfirmDeleteModal
        isOpen={deleteTargetOrder}
        onClose={() => setDeleteTargetOrder(false)}
        onConfirm={handleConfirmDeleteOrder}
        title="¿Eliminar orden de proveedor externo?"
        itemName={`${order.empresa} — ${order.titulo}`}
        description="Se eliminará permanentemente esta orden de proveedor y todos sus archivos adjuntos en PostgreSQL."
      />

      {/* Double confirm delete attachment */}
      <DoubleConfirmDeleteModal
        isOpen={Boolean(deleteTargetAttachment)}
        onClose={() => setDeleteTargetAttachment(null)}
        onConfirm={handleConfirmDeleteAttachment}
        title="¿Eliminar archivo adjunto?"
        itemName={deleteTargetAttachment?.nombreArchivo}
        description="Se eliminará permanentemente este archivo adjunto de PostgreSQL."
      />
    </>
  );
};
