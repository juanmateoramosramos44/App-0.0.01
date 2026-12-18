import React, { useMemo, useState } from 'react';
import {
  Building2,
  Search,
  Calendar,
  MapPin,
  UserCheck,
  Paperclip,
  Image as ImageIcon,
  Plus,
  Loader2,
  ArrowRightLeft
} from 'lucide-react';
import type { ExternalVendorOrder, VendorOrderStatus } from '../../types';
import { ProveedorDetailModal } from './ProveedorDetailModal';

interface ProveedoresPanelProps {
  orders: ExternalVendorOrder[];
  isLoading: boolean;
  onOrderUpdated: (order: ExternalVendorOrder) => void;
  onOrderDeleted: (orderId: string) => void;
  onCreateNewVendor: () => void;
}

const STATUS_BADGE: Record<VendorOrderStatus, string> = {
  'Programado': 'bg-slate-100 text-slate-800 border-slate-300',
  'En proceso': 'bg-amber-50 text-amber-800 border-amber-300',
  'Finalizado': 'bg-emerald-50 text-emerald-800 border-emerald-300'
};

const VendorOrderCard = React.memo<{
  order: ExternalVendorOrder;
  onOpen: (order: ExternalVendorOrder) => void;
}>(({ order, onOpen }) => {
  const photos = (order.adjuntos || []).filter((a) => a.esFoto);
  const docsCount = (order.adjuntos || []).length - photos.length;

  return (
    <div
      onClick={() => onOpen(order)}
      className="cv-auto bg-white rounded-2xl border border-slate-200 hover:border-emerald-400 p-4 transition-colors cursor-pointer shadow-2xs flex flex-col justify-between gap-3"
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Building2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="text-xs font-extrabold text-emerald-800 truncate">
              {order.empresa}
            </span>
          </div>
          <span
            className={`px-2 py-0.5 rounded-md text-[10px] font-bold border shrink-0 ${
              STATUS_BADGE[order.estado] || STATUS_BADGE['Programado']
            }`}
          >
            {order.estado}
          </span>
        </div>

        <h3 className="text-sm font-bold text-slate-900 line-clamp-2 leading-snug">
          {order.titulo}
        </h3>

        {order.descripcion && (
          <p className="text-xs text-slate-600 line-clamp-2 leading-relaxed">
            {order.descripcion}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-600 pt-1">
          {order.areaEquipo && (
            <span className="inline-flex items-center gap-1 font-medium text-slate-700">
              <MapPin className="w-3 h-3 text-slate-400" />
              <span className="truncate max-w-[160px]">{order.areaEquipo}</span>
            </span>
          )}
          {order.tecnicoContacto && (
            <span className="inline-flex items-center gap-1 text-slate-600">
              <UserCheck className="w-3 h-3 text-slate-400" />
              <span className="truncate max-w-[140px]">{order.tecnicoContacto}</span>
            </span>
          )}
          {(order.fechaInicio || order.fechaFin) && (
            <span className="inline-flex items-center gap-1 text-slate-600 tabular-nums">
              <Calendar className="w-3 h-3 text-slate-400" />
              <span>
                {order.fechaInicio || '—'} → {order.fechaFin || '—'}
              </span>
            </span>
          )}
        </div>
      </div>

      <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {photos.slice(0, 3).map((p) => (
            <div
              key={p.id}
              className="w-8 h-8 rounded-lg overflow-hidden border border-slate-200 bg-slate-100 shrink-0"
            >
              <img
                src={p.thumbUrl || `${p.url}?size=thumb`}
                alt={p.nombreArchivo}
                loading="lazy"
                decoding="async"
                className="w-full h-full object-cover"
              />
            </div>
          ))}
          {photos.length > 3 && (
            <span className="text-[10px] font-bold text-slate-500 tabular-nums">
              +{photos.length - 3}
            </span>
          )}
          {photos.length === 0 && docsCount === 0 && (
            <span className="text-[11px] text-slate-400">Sin adjuntos</span>
          )}
        </div>

        <div className="flex items-center gap-2 text-[11px] text-slate-500 font-semibold tabular-nums shrink-0">
          {order.tareaOrigenId && (
            <span title="Trasladada desde tarea interna" className="text-blue-600">
              <ArrowRightLeft className="w-3.5 h-3.5" />
            </span>
          )}
          {photos.length > 0 && (
            <span className="inline-flex items-center gap-1">
              <ImageIcon className="w-3 h-3 text-emerald-600" />
              <span>{photos.length}</span>
            </span>
          )}
          {docsCount > 0 && (
            <span className="inline-flex items-center gap-1">
              <Paperclip className="w-3 h-3 text-blue-600" />
              <span>{docsCount}</span>
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

VendorOrderCard.displayName = 'VendorOrderCard';

export const ProveedoresPanel: React.FC<ProveedoresPanelProps> = ({
  orders,
  isLoading,
  onOrderUpdated,
  onOrderDeleted,
  onCreateNewVendor
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'Todos' | VendorOrderStatus>('Todos');
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);

  const selectedOrder = useMemo(
    () => (selectedOrderId ? orders.find((o) => o.id === selectedOrderId) || null : null),
    [orders, selectedOrderId]
  );

  const counts = useMemo(() => {
    let programado = 0;
    let enProceso = 0;
    let finalizado = 0;
    for (const o of orders) {
      if (o.estado === 'Finalizado') finalizado += 1;
      else if (o.estado === 'En proceso') enProceso += 1;
      else programado += 1;
    }
    return { total: orders.length, programado, enProceso, finalizado };
  }, [orders]);

  const filteredOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return orders.filter((o) => {
      if (statusFilter !== 'Todos' && o.estado !== statusFilter) return false;
      if (!q) return true;
      return (
        o.empresa.toLowerCase().includes(q) ||
        o.titulo.toLowerCase().includes(q) ||
        (o.descripcion || '').toLowerCase().includes(q) ||
        (o.areaEquipo || '').toLowerCase().includes(q) ||
        (o.tecnicoContacto || '').toLowerCase().includes(q)
      );
    });
  }, [orders, searchQuery, statusFilter]);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="bg-white rounded-2xl border border-slate-200 p-3.5 sm:p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'Todos', label: 'Todos', count: counts.total },
              { id: 'Programado', label: 'Programado', count: counts.programado },
              { id: 'En proceso', label: 'En proceso', count: counts.enProceso },
              { id: 'Finalizado', label: 'Finalizado', count: counts.finalizado }
            ] as const
          ).map((tab) => {
            const active = statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer tabular-nums border ${
                  active
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                }`}
              >
                {tab.label} ({tab.count})
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 flex-1 lg:max-w-md justify-end">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar empresa, trabajo, equipo o contacto..."
              className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>
          <button
            type="button"
            onClick={onCreateNewVendor}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Nuevo Proveedor</span>
          </button>
        </div>
      </div>

      {/* Content */}
      {isLoading && orders.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-10 flex items-center justify-center gap-2 text-xs font-semibold text-slate-600">
          <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
          <span>Cargando trabajos de proveedores externos...</span>
        </div>
      ) : filteredOrders.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center space-y-2">
          <Building2 className="w-9 h-9 text-slate-300 mx-auto" />
          <p className="text-sm font-bold text-slate-800">
            {orders.length === 0
              ? 'No hay trabajos con proveedores externos registrados'
              : 'Ningún trabajo coincide con el filtro actual'}
          </p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Puedes registrar un nuevo trabajo desde "+ Nueva Tarea" eligiendo la opción Proveedores externos, o trasladar una tarea interna con "Pasar a Proveedores".
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
          {filteredOrders.map((order) => (
            <VendorOrderCard
              key={order.id}
              order={order}
              onOpen={(o) => setSelectedOrderId(o.id)}
            />
          ))}
        </div>
      )}

      {/* Detail Modal */}
      <ProveedorDetailModal
        order={selectedOrder}
        onClose={() => setSelectedOrderId(null)}
        onUpdated={(updatedOrder) => onOrderUpdated(updatedOrder)}
        onDeleted={(deletedId) => {
          setSelectedOrderId(null);
          onOrderDeleted(deletedId);
        }}
      />
    </div>
  );
};
