import React, { useState, useEffect } from 'react';
import { Icon } from '@/design-system';
import { useNavigate, useSearchParams } from 'react-router-dom';
import axiosClient from '../../../../api/axiosClient';
import { useAuthStore } from '../../../../store/authStore';
import { ConsumptionOrderDetailsModal } from '../components/ConsumptionOrderDetailsModal';
import { CreateConsumptionOrderModal } from '../components/CreateConsumptionOrderModal';
import { CollapsibleFilterPanel } from '../../../../components/shared/CollapsibleFilterPanel';

interface Order {
  uuid: string;
  order_number: string;
  status: string;
  created_at: string;
  resolved_at: string | null;
  requester: { first_name?: string; name?: string; last_name?: string };
  requesting_area?: { name: string };
}

export const ConsumptionOrdersPage: React.FC = () => {
  const navigate = useNavigate();
  const { user } = useAuthStore() as any;
  const isWarehouseUser = ['ADMIN_ALM', 'OPERATOR_ALM', 'SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(user?.role?.code);
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasLoadedOrders, setHasLoadedOrders] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [selectedStatus, setSelectedStatus] = useState<string>(''); // empty means all
  const [searchTerm, setSearchTerm] = useState('');
  
  const [selectedOrderUuid, setSelectedOrderUuid] = useState<string | null>(null);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [searchParams] = useSearchParams();

  const filterAreaId = searchParams.get('area_id');
  const filterAreaName = searchParams.get('area_name') || searchParams.get('area');

  useEffect(() => {
    const orderId = searchParams.get('order_id');
    if (orderId) {
      setSelectedOrderUuid(orderId);
    }
  }, [searchParams]);

  useEffect(() => {
    fetchOrders();
    // Configurar polling cada 10 segundos para actualizar la vista asíncronamente
    const interval = setInterval(() => {
      fetchOrders(true);
    }, 10000);
    return () => clearInterval(interval);
  }, [selectedStatus, filterAreaId]);

  // Manejo del escaner físico (teclado)
  useEffect(() => {
    let barcode = '';
    let reading = false;
    let timeout: NodeJS.Timeout;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (e.key === 'Enter') {
        if (barcode.length > 3) {
          // El QR puede ser solo el UUID, 'ORD-uuid', o una URL completa
          const scannedStr = barcode.trim();
          let uuidToOpen = scannedStr;
          
          if (scannedStr.includes('order_id=')) {
            const match = scannedStr.match(/order_id=([^&]+)/);
            if (match) {
              uuidToOpen = match[1];
            }
          } else if (scannedStr.startsWith('ORD-')) {
            uuidToOpen = scannedStr.substring(4);
          }
          
          setSelectedOrderUuid(uuidToOpen);
        }
        barcode = '';
        reading = false;
        return;
      }
      if (!reading) reading = true;
      if (e.key.length === 1) barcode += e.key;

      clearTimeout(timeout);
      timeout = setTimeout(() => {
        barcode = '';
        reading = false;
      }, 100); 
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      clearTimeout(timeout);
    };
  }, []);

  const fetchOrders = async (isSilent = false) => {
    try {
      if (!isSilent) setLoading(true);
      const params = new URLSearchParams();
      if (selectedStatus) params.append('status', selectedStatus);
      if (filterAreaId) params.append('area_id', filterAreaId);
      
      const queryString = params.toString();
      const url = queryString ? `/warehouse/consumption-orders?${queryString}` : '/warehouse/consumption-orders';
      const response = await axiosClient.get(url);
      setOrders(response.data);
      setHasLoadedOrders(true);
      setLoadError(false);
    } catch (error) {
      console.error('Error fetching orders:', error);
      setLoadError(true);
    } finally {
      if (!isSilent) setLoading(false);
    }
  };

  const getStatusConfig = (status: string) => {
    switch(status) {
      case 'PENDIENTE': return { color: 'text-warning', bg: 'bg-warning/10', border: 'border-warning/20', label: 'Pendiente' };
      case 'PREPARANDO': return { color: 'text-info', bg: 'bg-info/10', border: 'border-info/20', label: 'Preparando' };
      case 'SURTIDA': return { color: 'text-success', bg: 'bg-success/10', border: 'border-success/20', label: 'Surtida' };
      case 'CANCELADA': return { color: 'text-destructive', bg: 'bg-destructive/10', border: 'border-destructive/20', label: 'Cancelada' };
      default: return { color: 'text-muted-foreground', bg: 'bg-muted/10', border: 'border-muted/20', label: status };
    }
  };

  const normalizeSearch = (value: string) =>
    value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-MX').trim();
  const normalizedSearchTerm = normalizeSearch(searchTerm);
  const filteredOrders = orders.filter((order) => {
    if (!normalizedSearchTerm) return true;
    const requesterName = `${order.requester?.first_name || order.requester?.name || ''} ${order.requester?.last_name || ''}`;
    const searchableValues = [
      order.order_number,
      requesterName,
      order.requesting_area?.name || '',
      getStatusConfig(order.status).label,
      order.status
    ];
    return searchableValues.some((value) => normalizeSearch(String(value)).includes(normalizedSearchTerm));
  });

  return (
    <div className="flex flex-col h-full bg-background relative overflow-x-hidden">
      <div className="p-4 sm:p-6 lg:p-8 pb-32 sm:pb-16 space-y-4 flex flex-col h-full">
        {/* Header */}
        <section className="bg-card rounded-xl border border-border shadow-sm p-5 w-full shrink-0">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-4 mb-0">
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className="inline-flex items-center rounded-md border border-border px-2.5 py-0.5 text-xs font-semibold bg-secondary/50 font-mono text-foreground">
                  Módulo de Almacén
                </span>
                {filterAreaName && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-blue-500/40 px-2.5 py-0.5 text-xs font-black bg-blue-500/10 text-blue-400">
                    Área: {filterAreaName}
                  </span>
                )}
              </div>
              <h1 className="text-3xl font-black text-foreground tracking-tight">
                Órdenes de Consumo {filterAreaName ? `- ${filterAreaName}` : ''}
              </h1>
              <p className="text-muted-foreground font-semibold mt-1">
                {filterAreaName 
                  ? `Gestión y solicitud de materiales exclusivos para el área de ${filterAreaName}` 
                  : 'Gestión y surtido de materiales solicitados por áreas'}
              </p>
            </div>
            <div className="flex flex-col sm:flex-row w-full sm:w-auto gap-2 sm:gap-3">
              {filterAreaId && (
                <button
                  onClick={() => navigate('/warehouse/orders')}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-border text-muted-foreground hover:text-foreground transition-colors"
                >
                  Ver Todas las Áreas
                </button>
              )}
              <button 
                onClick={() => setIsCreateModalOpen(true)}
                className="flex items-center justify-center gap-2 bg-primary text-primary-foreground px-4 py-2 rounded-xl font-medium hover:bg-primary/90 transition-colors shadow-sm"
              >
                <Icon name="add" size={20} />
                <span>Nueva Orden {filterAreaName ? `(${filterAreaName})` : ''}</span>
              </button>
            </div>
          </div>
        </section>

        {/* Filtros por estado */}
        <CollapsibleFilterPanel
          title="Filtros de Búsqueda"
          description="Consulta las órdenes según su estado actual."
          summary={`${selectedStatus ? `Estado: ${getStatusConfig(selectedStatus).label}` : 'Todos los estados'}${searchTerm ? ` · Búsqueda: ${searchTerm}` : ''}`}
          className="shrink-0"
        >
          <div className="flex gap-2 overflow-x-auto pb-1" role="group" aria-label="Filtrar órdenes por estado">
            {['', 'PENDIENTE', 'PREPARANDO', 'SURTIDA', 'CANCELADA'].map(status => (
              <button
                key={status}
                type="button"
                onClick={() => setSelectedStatus(status)}
                aria-pressed={selectedStatus === status}
                className={`min-h-12 shrink-0 rounded-lg border px-4 py-2.5 text-sm font-bold transition-colors ${
                  selectedStatus === status
                    ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                    : 'border-border bg-background text-foreground hover:bg-muted/70'
                }`}
              >
                {status === '' ? 'Todas' : getStatusConfig(status).label}
              </button>
            ))}
          </div>
          <div className="mt-4 flex flex-col gap-3 border-t border-border/70 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative w-full max-w-2xl">
              <label htmlFor="consumption-orders-search" className="sr-only">Buscar órdenes de consumo</label>
              <Icon name="search" size={20} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                id="consumption-orders-search"
                type="search"
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder="Buscar por folio, solicitante, área o estado..."
                className="h-12 w-full rounded-lg border border-border bg-background pl-14 pr-4 text-base font-medium text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                style={{ paddingLeft: '3.5rem' }}
              />
            </div>
            <p className="shrink-0 text-sm font-semibold text-muted-foreground" aria-live="polite">
              Mostrando {filteredOrders.length} de {orders.length} órdenes
            </p>
          </div>
        </CollapsibleFilterPanel>

      <div className="bg-card rounded-2xl shadow-sm border border-border flex-1 flex flex-col overflow-hidden">
        {loadError && (
          <div role="alert" className="flex flex-col gap-3 border-b border-destructive/30 bg-destructive/10 p-4 text-foreground sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm font-semibold">
              {hasLoadedOrders
                ? 'No se pudo actualizar la lista. Se conservan los datos recibidos anteriormente.'
                : 'No se pudieron cargar las órdenes. Verifica la conexión e inténtalo de nuevo.'}
            </p>
            <button
              type="button"
              onClick={() => fetchOrders()}
              disabled={loading}
              className="min-h-11 rounded-lg border border-border bg-card px-4 py-2 text-sm font-bold text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              Reintentar
            </button>
          </div>
        )}
        <div className="flex-1 overflow-auto">
          {loading ? (
            <div className="p-8 text-center text-muted-foreground">Cargando órdenes...</div>
          ) : loadError && !hasLoadedOrders ? (
            <div className="p-8 text-center text-muted-foreground">La lista no está disponible todavía.</div>
          ) : filteredOrders.length === 0 ? (
            <div className="p-12 flex flex-col items-center justify-center text-center">
              <Icon name={searchTerm ? 'search_off' : 'inventory_2'} size={48} className="text-muted-foreground/50 mb-4" />
              <h3 className="text-lg font-medium text-foreground">{searchTerm ? 'No se encontraron coincidencias' : 'No hay órdenes'}</h3>
              <p className="text-muted-foreground text-sm max-w-sm mt-2">
                {searchTerm ? 'Prueba con otro folio, solicitante, área o estado.' : 'No se encontraron órdenes de consumo con los filtros seleccionados.'}
              </p>
            </div>
          ) : (
            <>
              {/* VISTA MOBILE: Tarjetas táctiles legibles */}
              <div className="md:hidden divide-y divide-border">
                {filteredOrders.map(order => {
                  const conf = getStatusConfig(order.status);
                  return (
                    <article
                      key={order.uuid} 
                      className="p-4 flex flex-col gap-3 bg-card"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <span className="font-mono font-bold text-base text-primary">
                            {order.order_number}
                          </span>
                          <div className="text-xs font-semibold text-foreground/90 mt-0.5">
                            {order.requester?.first_name} {order.requester?.last_name}
                          </div>
                        </div>
                        <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold border shrink-0 ${conf.bg} ${conf.color} ${conf.border}`}>
                          {conf.label}
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-xs text-muted-foreground pt-1 border-t border-border/40">
                        <span className="truncate">
                          {isWarehouseUser ? (order.requesting_area?.name || 'N/A') : 'Almacén'}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Icon name="schedule" size={13} />
                          <span>{new Date(order.created_at).toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => setSelectedOrderUuid(order.uuid)}
                        className="min-h-11 w-full py-2 bg-secondary/80 border border-border rounded-xl text-sm font-bold hover:border-primary/50 hover:text-primary transition-all flex items-center justify-center gap-1.5"
                      >
                        <Icon name="visibility" size={16} /> Ver Detalles de la Orden
                      </button>
                    </article>
                  );
                })}
              </div>

              {/* VISTA DESKTOP: Tabla completa */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left border-collapse min-w-[800px]">
                  <thead className="bg-muted/30 sticky top-0 z-10 backdrop-blur-sm border-b border-border">
                    <tr>
                      <th className="px-5 py-4 text-sm font-semibold text-muted-foreground">Orden</th>
                      <th className="px-5 py-4 text-sm font-semibold text-muted-foreground">Estatus</th>
                      <th className="px-5 py-4 text-sm font-semibold text-muted-foreground">Solicitante</th>
                      <th className="px-5 py-4 text-sm font-semibold text-muted-foreground">{isWarehouseUser ? 'Área Origen' : 'Área Destino'}</th>
                      <th className="px-5 py-4 text-sm font-semibold text-muted-foreground">Creación</th>
                      <th className="px-5 py-4 text-sm font-semibold text-muted-foreground text-center">Acciones</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredOrders.map(order => {
                      const conf = getStatusConfig(order.status);
                      return (
                        <tr key={order.uuid} className="hover:bg-muted/20 transition-colors">
                          <td className="px-5 py-4">
                            <div className="font-mono font-bold text-primary">{order.order_number}</div>
                          </td>
                          <td className="px-5 py-4">
                            <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold border ${conf.bg} ${conf.color} ${conf.border}`}>
                              {conf.label}
                            </span>
                          </td>
                          <td className="px-5 py-4 max-w-[200px]">
                            <div className="font-medium text-foreground truncate" title={`${order.requester?.first_name || ''} ${order.requester?.last_name || ''}`.trim()}>
                              {order.requester?.first_name} {order.requester?.last_name}
                            </div>
                          </td>
                          <td className="px-5 py-4">
                            <div className="text-muted-foreground text-sm">{isWarehouseUser ? (order.requesting_area?.name || 'N/A') : 'Almacén'}</div>
                          </td>
                          <td className="px-5 py-4 text-sm text-muted-foreground">
                            <div className="flex items-center gap-1.5">
                              <Icon name="schedule" size={14} />
                              {new Date(order.created_at).toLocaleString()}
                            </div>
                          </td>
                          <td className="px-5 py-4 text-center">
                            <button 
                              onClick={() => setSelectedOrderUuid(order.uuid)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-background border border-border rounded-lg text-sm font-medium hover:border-primary/50 hover:text-primary transition-all cursor-pointer"
                            >
                              <Icon name="visibility" size={16} /> Detalles
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>

      {selectedOrderUuid && (
        <ConsumptionOrderDetailsModal 
          isOpen={!!selectedOrderUuid}
          orderUuid={selectedOrderUuid}
          onClose={() => {
            setSelectedOrderUuid(null);
            fetchOrders();
          }}
        />
      )}

      {isCreateModalOpen && (
        <CreateConsumptionOrderModal 
          isOpen={isCreateModalOpen}
          initialAreaId={filterAreaId ? Number(filterAreaId) : undefined}
          onClose={() => {
            setIsCreateModalOpen(false);
            fetchOrders();
          }}
        />
      )}
    </div>
    </div>
  );
};
