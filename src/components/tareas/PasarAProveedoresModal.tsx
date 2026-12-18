import React, { useState, useRef } from 'react';
import {
  X,
  Building2,
  ArrowRightLeft,
  Loader2,
  Paperclip,
  Image as ImageIcon,
  Calendar
} from 'lucide-react';
import type { ExternalVendorOrder, MaintenanceTask, VendorOrderStatus } from '../../types';
import { useMaintenance } from '../../context/MaintenanceContext';
import { compressImageFileForUpload } from '../../utils/imageCompression';

interface PasarAProveedoresModalProps {
  task: MaintenanceTask | null;
  onClose: () => void;
  onMigrated: (createdOrder: ExternalVendorOrder) => void;
}

const mapTaskStatusToVendorStatus = (status?: MaintenanceTask['status']): VendorOrderStatus => {
  if (status === 'completada') return 'Finalizado';
  if (status === 'en_progreso') return 'En proceso';
  return 'Programado';
};

export const PasarAProveedoresModal: React.FC<PasarAProveedoresModalProps> = ({
  task,
  onClose,
  onMigrated
}) => {
  const { currentUser, removeMigratedTaskLocally, notify } = useMaintenance();
  const extraFilesInputRef = useRef<HTMLInputElement | null>(null);

  const [empresa, setEmpresa] = useState('');
  const [tecnicoContacto, setTecnicoContacto] = useState('');
  const [titulo, setTitulo] = useState(task?.title || '');
  const [descripcion, setDescripcion] = useState(task?.description || '');
  const [areaEquipo, setAreaEquipo] = useState(
    task?.area || task?.equipmentTag || ''
  );
  const [fechaInicio, setFechaInicio] = useState(
    task?.createdAt ? String(task.createdAt).slice(0, 10) : new Date().toISOString().slice(0, 10)
  );
  const [fechaFin, setFechaFin] = useState(task?.dueDate || '');
  const [estado, setEstado] = useState<VendorOrderStatus>(mapTaskStatusToVendorStatus(task?.status));
  const [extraFiles, setExtraFiles] = useState<File[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  if (!task) return null;

  const existingPhotoCount =
    (Array.isArray(task.photos) ? task.photos.length : 0) +
    (Array.isArray(task.completionPhotos) ? task.completionPhotos.length : 0) +
    (Array.isArray(task.comments)
      ? task.comments.reduce((acc, c) => acc + (Array.isArray(c.photos) ? c.photos.length : 0), 0)
      : 0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!empresa.trim()) {
      notify('Debes indicar el nombre de la empresa o proveedor externo.');
      return;
    }
    if (!titulo.trim()) {
      notify('El título del trabajo es obligatorio.');
      return;
    }
    setIsSubmitting(true);
    try {
      const fd = new FormData();
      fd.append('empresa', empresa.trim());
      fd.append('tecnicoContacto', tecnicoContacto.trim());
      fd.append('titulo', titulo.trim());
      fd.append('descripcion', descripcion.trim());
      fd.append('areaEquipo', areaEquipo.trim());
      fd.append('fechaInicio', fechaInicio.trim());
      fd.append('fechaFin', fechaFin.trim());
      fd.append('estado', estado);
      if (currentUser?.id) fd.append('creadoPorId', currentUser.id);
      if (currentUser?.displayName) fd.append('creadoPor', currentUser.displayName);

      for (const file of extraFiles) {
        const processed = file.type.startsWith('image/')
          ? await compressImageFileForUpload(file, { maxDimension: 1600, quality: 0.82 })
          : file;
        fd.append('files', processed, processed.name || file.name);
      }

      const res = await fetch(`/api/tareas/${encodeURIComponent(task.id)}/pasar-a-proveedores`, {
        method: 'POST',
        headers: {
          ...(currentUser?.id ? { 'X-User-Id': currentUser.id } : {})
        },
        body: fd
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.orden) {
        throw new Error(data.error || 'No se pudo migrar la tarea a Proveedores.');
      }

      removeMigratedTaskLocally(task.id);
      notify(`Tarea trasladada al módulo de Proveedores (${empresa.trim()})`);
      onMigrated(data.orden as ExternalVendorOrder);
      onClose();
    } catch (err: any) {
      notify(err?.message || 'Error al trasladar la tarea a Proveedores');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-slate-900/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl shadow-2xl max-w-xl w-full max-h-[92vh] flex flex-col overflow-hidden border border-slate-200"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-emerald-500/20 text-emerald-400 shrink-0">
              <ArrowRightLeft className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-bold text-white truncate">
                Pasar a Proveedores Externos
              </h3>
              <p className="text-[11px] text-slate-400 truncate">
                Traslado atómico con transferencia de fotos, fechas y adjuntos
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 sm:p-5 overflow-y-auto space-y-4">
          {existingPhotoCount > 0 && (
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 flex items-center gap-2">
              <ImageIcon className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>
                Se transferirán automáticamente <strong>{existingPhotoCount}</strong> foto(s) existente(s) de esta tarea sin pérdida de archivos.
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1">
                Empresa / Proveedor *
              </label>
              <div className="relative">
                <Building2 className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={empresa}
                  onChange={(e) => setEmpresa(e.target.value)}
                  placeholder="Ej: Schindler, York, Climatización S.A."
                  className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  required
                  autoFocus
                />
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1">
                Técnico o Contacto
              </label>
              <input
                type="text"
                value={tecnicoContacto}
                onChange={(e) => setTecnicoContacto(e.target.value)}
                placeholder="Nombre y teléfono del técnico"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1">
              Trabajo a Realizar *
            </label>
            <input
              type="text"
              value={titulo}
              onChange={(e) => setTitulo(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1">
                Área o Equipo
              </label>
              <input
                type="text"
                value={areaEquipo}
                onChange={(e) => setAreaEquipo(e.target.value)}
                placeholder="Ej: Chiller 1, Ascensor Principal"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1">
                Estado
              </label>
              <select
                value={estado}
                onChange={(e) => setEstado(e.target.value as VendorOrderStatus)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              >
                <option value="Programado">Programado</option>
                <option value="En proceso">En proceso</option>
                <option value="Finalizado">Finalizado</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1 flex items-center gap-1">
                <Calendar className="w-3 h-3 text-slate-500" />
                <span>Fecha de Inicio</span>
              </label>
              <input
                type="date"
                value={fechaInicio}
                onChange={(e) => setFechaInicio(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 tabular-nums"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1 flex items-center gap-1">
                <Calendar className="w-3 h-3 text-slate-500" />
                <span>Fecha Fin / Programada</span>
              </label>
              <input
                type="date"
                value={fechaFin}
                onChange={(e) => setFechaFin(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 tabular-nums"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wider mb-1">
              Descripción / Alcance del Servicio
            </label>
            <textarea
              rows={3}
              value={descripcion}
              onChange={(e) => setDescripcion(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div className="pt-1">
            <input
              ref={extraFilesInputRef}
              type="file"
              multiple
              accept="image/*,application/pdf,.pdf,.doc,.docx,.xls,.xlsx,.csv"
              className="hidden"
              onChange={(e) => {
                const picked = Array.from(e.target.files || []);
                e.target.value = '';
                if (picked.length > 0) setExtraFiles((prev) => [...prev, ...picked]);
              }}
            />
            <button
              type="button"
              onClick={() => extraFilesInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              <Paperclip className="w-3.5 h-3.5 text-emerald-600" />
              <span>
                {extraFiles.length > 0
                  ? `${extraFiles.length} archivo(s) adicional(es) listo(s) — Agregar más`
                  : '+ Adjuntar cotización, PDF o fotos adicionales'}
              </span>
            </button>
          </div>

          <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="inline-flex items-center gap-1.5 px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold shadow-sm cursor-pointer"
            >
              {isSubmitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ArrowRightLeft className="w-3.5 h-3.5" />
              )}
              <span>{isSubmitting ? 'Migrando...' : 'Confirmar Traslado a Proveedores'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
