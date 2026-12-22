import React, { useState, useEffect } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import axiosClient from '../../../../api/axiosClient';
import { MapPin, Loader2, RefreshCw, QrCode, ShieldAlert, FilterX, Info, X, Layers, Trash2, ChevronUp, ChevronDown } from '@/design-system/components/Icon/googleIconCompat';
import { Badge, Input, Button, TopBar } from '../../../../design-system';
import { BajaBottomSheet } from '../components/BajaBottomSheet.container';
import { InfoBottomSheet } from '../components/InfoBottomSheet.container';
import { ConsumoBottomSheet } from '../components/ConsumoBottomSheet.container';
import { ManualEntryBottomSheet } from '../components/ManualEntryBottomSheet.container';
import { useAuthStore } from '../../../../store/authStore';
import { canViewCosts } from '../../../../utils/authHelpers';
import { useDebouncedValue } from '../../../../hooks/useDebouncedValue';
import { useActiveTagsQuery, useMaterialFamiliesQuery, useRankingsQuery } from '../../../materials/hooks/useMaterialsQueries';
import { TFSelect } from '../../../../components/tf-ui';
import { CollapsibleFilterPanel } from '../../../../components/shared/CollapsibleFilterPanel';

export const WarehouseInventoryPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { hasPermission, user } = useAuthStore();
  const userRole = (typeof user?.role === 'string' ? user.role : (user?.role?.code || user?.role?.name))?.toUpperCase() || '';
  const isAdminAlm = ['ADMIN_ALM', 'ADMIN_ALMACEN', 'SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(userRole);
  const allowCosts = canViewCosts(user);
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [family, setFamily] = useState('');
  const [ranking, setRanking] = useState('');
  const [page, setPage] = useState(1);
  const [selectedBajaItem, setSelectedBajaItem] = useState<any>(null);
  const [resolutionRequestId, setResolutionRequestId] = useState<string | null>(searchParams.get('waste_request_id'));
  const [selectedInfoItem, setSelectedInfoItem] = useState<any>(null);
  const [isManualEntryModalOpen, setIsManualEntryModalOpen] = useState(false);
  const [isConsumoModalOpen, setIsConsumoModalOpen] = useState(false);
  const [isBajaModalOpen, setIsBajaModalOpen] = useState(false);
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const pageSize = 50; // Internal pagination size

  useEffect(() => {
    if (searchParams.has('waste_request_id')) {
      searchParams.delete('waste_request_id');
      setSearchParams(searchParams, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const debouncedSearch = useDebouncedValue(search, 300);

  const tagsQuery = useActiveTagsQuery();
  const activeTags = tagsQuery.data || [];
  const familiesQuery = useMaterialFamiliesQuery({ pageSize: 'all', status: 'active' });
  const families = familiesQuery.data?.items || [];
  const rankingsQuery = useRankingsQuery();
  const rankings = rankingsQuery.data?.items || [];

  const hasFilters = Boolean(search || tag || family || ranking);
  const clearFilters = () => { setSearch(''); setTag(''); setFamily(''); setRanking(''); setPage(1); };

  const { data, isLoading, isError, isPlaceholderData, refetch, isRefetching } = useQuery({
    queryKey: ['warehouse', 'inventory', debouncedSearch, tag, family, ranking, page],
    queryFn: async () => {
      const response = await axiosClient.get('/warehouse/inventory', {
        params: { search: debouncedSearch, tag, family, ranking, limit: pageSize, offset: (page - 1) * pageSize }
      });
      return response.data.data;
    },
    placeholderData: keepPreviousData
  });

  const total = data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="flex flex-col h-full bg-background relative overflow-x-hidden">

      <div className="p-4 sm:p-6 lg:p-8 space-y-4 pb-32 sm:pb-16">
        {/* Header (Mismo diseño que MaterialModuleHeader) */}
        <section className="bg-card rounded-xl border border-border shadow-sm p-5 w-full">
          <div className="flex w-full min-w-0 flex-col gap-5 2xl:flex-row 2xl:items-end 2xl:justify-between">
            <div className="w-full min-w-0 flex-1">
              <h1 className="text-3xl font-black text-foreground tracking-tight">Inventario de Almacén</h1>
              <p className="text-muted-foreground font-semibold mt-1">Gestión y consulta de existencias físicas en tiempo real.</p>
              
              <div className="flex flex-wrap items-center gap-3 mt-3">
                <div className="flex items-center gap-1.5 text-xs font-bold text-foreground bg-secondary/50 px-2.5 py-1 rounded-md border border-border">
                  <span aria-live="polite">
                    {isPlaceholderData
                      ? 'Actualizando inventario…'
                      : isLoading && !data
                        ? 'Cargando existencias…'
                        : isError && !data
                          ? 'Inventario no disponible'
                          : isError
                            ? 'Datos anteriores en pantalla'
                            : `${total} Total en Stock`}
                  </span>
                </div>
              </div>
            </div>
            
            <div className="grid w-full min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 2xl:w-auto 2xl:grid-cols-4 sm:gap-3">
              <Button 
                variant="outline"
                size="lg" 
                onClick={() => refetch()} 
                disabled={isRefetching}
                className="h-12 w-full min-w-0 justify-center gap-2 px-3 text-center text-sm font-bold shadow-sm bg-background text-foreground border-border hover:bg-muted sm:text-base"
              >
                <RefreshCw className={`w-4 h-4 sm:w-5 sm:h-5 mr-1.5 sm:mr-2 shrink-0 ${isRefetching ? 'animate-spin' : ''}`} />
                <span className="leading-tight">Actualizar</span>
              </Button>
              {isAdminAlm && (
                <Button
                  variant="destructive"
                  size="lg"
                  onClick={() => setIsBajaModalOpen(true)}
                  className="h-12 w-full min-w-0 justify-center gap-2 px-3 text-center text-sm font-bold shadow-sm bg-red-600 hover:bg-red-700 text-white sm:text-base"
                >
                  <Trash2 className="w-4 h-4 sm:w-5 sm:h-5 mr-1.5 sm:mr-2 shrink-0" />
                  <span className="leading-tight">Baja</span>
                </Button>
              )}
              {hasPermission('warehouse.consume') && (
                <Button
                  variant="primary"
                  size="lg"
                  onClick={() => setIsConsumoModalOpen(true)}
                  className="h-12 w-full min-w-0 justify-center gap-2 px-3 text-center text-sm font-bold shadow-sm bg-blue-600 hover:bg-blue-700 text-white border-blue-600 sm:text-base"
                >
                  <QrCode className="w-4 h-4 sm:w-5 sm:h-5 mr-1.5 sm:mr-2 shrink-0" />
                  <span className="leading-tight">Consumo</span>
                </Button>
              )}
              {isAdminAlm && (
                <Button
                  variant="secondary"
                  size="lg"
                  onClick={() => setIsManualEntryModalOpen(true)}
                  className="h-12 w-full min-w-0 justify-center gap-2 px-3 text-center text-sm font-bold shadow-sm bg-emerald-700 hover:bg-emerald-800 text-white border-emerald-700 sm:text-base"
                >
                  <Layers className="w-4 h-4 sm:w-5 sm:h-5 mr-1.5 sm:mr-2 shrink-0" />
                  <span className="leading-tight">Ingreso</span>
                </Button>
              )}
            </div>
          </div>
        </section>

        {/* Filters Panel (Mismo diseño que SubcatalogFiltersPanel) */}
        <CollapsibleFilterPanel
          title="Filtros de Búsqueda"
          description="Encuentra existencias por QR, código, familia, ranking o etiquetas."
          summary={hasFilters ? 'Hay filtros de inventario aplicados' : 'Sin filtros adicionales'}
          actions={hasFilters && <Button variant="ghost" size="sm" onClick={clearFilters} className="min-h-11 text-muted-foreground hover:text-foreground font-bold"><FilterX className="mr-2 size-4 shrink-0" />Limpiar búsqueda</Button>}
        >
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
            <div className="relative w-full">
              <QrCode className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <Input
                placeholder="Buscar por QR, lote o material"
                value={search}
                onChange={e => { setSearch(e.target.value); setPage(1); }}
                className="!pl-10 font-medium w-full h-14 rounded-xl"
              />
            </div>
            <div className="relative w-full">
              <TFSelect
                placeholder="Filtrar por familia"
                value={family ? family.split(',') : []}
                onChange={(e: any) => { setFamily(e.target.value.join(',')); setPage(1); }}
                options={families.map((f: any) => ({ value: String(f.uuid), label: f.code ? `${f.code} - ${f.name}` : f.name }))}
                isMulti={true}
                containerClassName="!gap-0 h-14"
              />
            </div>
            <div className="relative w-full">
              <TFSelect
                placeholder="Filtrar por ranking"
                value={ranking ? ranking.split(',') : []}
                onChange={(e: any) => { setRanking(e.target.value.join(',')); setPage(1); }}
                options={rankings.map((r: any) => ({ value: String(r.id), label: `${r.nomenclature} - ${r.name}` }))}
                isMulti={true}
                containerClassName="!gap-0 h-14"
              />
            </div>
            <div className="relative w-full">
              <TFSelect
                placeholder="Filtrar por etiquetas"
                value={tag ? tag.split(',') : []}
                onChange={(e: any) => { setTag(e.target.value.join(',')); setPage(1); }}
                options={activeTags.map((opt: any) => ({ value: String(opt.uuid || opt.id), label: opt.name }))}
                isMulti={true}
                containerClassName="!gap-0 h-14"
              />
            </div>
          </div>
        </CollapsibleFilterPanel>
      </div>

      <div className="flex-1 p-4 sm:p-6 overflow-auto">
        {isError && (
          <div role="alert" className="mb-4 flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-foreground sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="font-bold">
                {data ? 'No se pudo actualizar el inventario' : 'No se pudo cargar el inventario'}
              </h2>
              <p className="text-sm text-muted-foreground">
                {data
                  ? 'Se conservan datos anteriores. Actualiza antes de realizar acciones sobre estas existencias.'
                  : 'No se muestran las existencias como si estuvieran vacías.'}
              </p>
            </div>
            <Button variant="outline" size="lg" onClick={() => refetch()} disabled={isRefetching} className="min-h-11">
              Reintentar
            </Button>
          </div>
        )}
        <div className="bg-card border border-border rounded-xl overflow-hidden shadow-sm">
          {/* Desktop Table View */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full border-separate border-spacing-0 text-sm">
              <thead>
                <tr>
                  <th className="bg-secondary/50 px-4 py-3 text-left font-black uppercase tracking-wider text-muted-foreground whitespace-nowrap">Material</th>
                  <th className="bg-secondary/50 px-4 py-3 text-left font-black uppercase tracking-wider text-muted-foreground whitespace-nowrap">Código</th>
                  <th className="bg-secondary/50 px-4 py-3 text-left font-black uppercase tracking-wider text-muted-foreground whitespace-nowrap">Ranking</th>
                  <th className="bg-secondary/50 px-4 py-3 text-left font-black uppercase tracking-wider text-muted-foreground whitespace-nowrap">Cantidad</th>
                  {allowCosts && <th className="bg-secondary/50 px-4 py-3 text-left font-black uppercase tracking-wider text-muted-foreground whitespace-nowrap">Valor (Total)</th>}
                  <th className="bg-secondary/50 px-4 py-3 text-right font-black uppercase tracking-wider text-muted-foreground whitespace-nowrap">Acciones</th>
                </tr>
              </thead>
              <tbody>
                {isPlaceholderData || (isLoading && !data) ? (
                  <tr>
                    <td colSpan={allowCosts ? 6 : 5} className="py-12 text-center text-muted-foreground">
                      <Loader2 className="animate-spin mx-auto mb-4" size={32} />
                      {isPlaceholderData ? 'Actualizando inventario…' : 'Cargando inventario…'}
                    </td>
                  </tr>
                ) : isError && !data ? (
                  <tr>
                    <td colSpan={allowCosts ? 6 : 5} className="py-12 text-center text-muted-foreground">
                      Inventario no disponible. Utiliza “Reintentar” para volver a consultar.
                    </td>
                  </tr>
                ) : data?.items?.length === 0 ? (
                  <tr>
                    <td colSpan={allowCosts ? 6 : 5} className="py-12 text-center text-muted-foreground">
                      No se encontraron unidades en stock.
                    </td>
                  </tr>
                ) : (
                  data?.items?.map((item: any, index: number) => (
                    <tr key={item.inventory_source === 'SILO' ? `silo-${item.silo_id}` : item.material_id ?? item.material?.id ?? item.material?.internal_code ?? `inventory-${index}`} className="group hover:bg-muted/20 transition-colors">
                      <td className="border-b border-border/50 px-4 py-3 align-middle font-bold text-foreground">
                        {item.material?.name || '---'}
                        {item.inventory_source === 'SILO' && <span className="ml-2 rounded bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-black uppercase text-cyan-600">Custodia Almacén</span>}
                      </td>
                      <td className="border-b border-border/50 px-4 py-3 align-middle text-muted-foreground">
                        {item.material?.internal_code || '---'}
                      </td>
                      <td className="border-b border-border/50 px-4 py-3 align-middle">
                        <Badge variant="secondary">
                          {item.material?.ranking?.nomenclature || '---'}
                        </Badge>
                      </td>
                      <td className="border-b border-border/50 px-4 py-3 align-middle">
                        <span className="font-bold text-lg text-primary">{Number(item.amount).toFixed(2)} <span className="text-sm text-muted-foreground">{item.material?.base_unit?.code || ''}</span></span>
                        {item.inventory_source === 'SILO' && <p className="mt-1 text-[11px] text-muted-foreground">Consumo directo en Extrusión · Lote(s): {item.silo?.current_lot_number || 'sin folio'}</p>}
                      </td>
                      {allowCosts && <td className="border-b border-border/50 px-4 py-3 align-middle">
                        <span className="font-bold text-lg text-emerald-500">${Number(item.total_value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      </td>}
                      <td className="border-b border-border/50 px-4 py-3 align-middle text-right">
                        <div className={`flex gap-2 ${item.inventory_source === 'SILO' ? 'flex-col items-center' : 'justify-end'}`}>
                          <Button 
                            variant="secondary" 
                            size="icon" 
                            onClick={() => setSelectedInfoItem(item)}
                            disabled={isError}
                            title="Ver detalles"
                          >
                            <Info size={16} />
                          </Button>
                          {Number(item.warehouse_amount) > 0 && <Button
                            variant="destructive" 
                            size="sm"
                            onClick={() => setSelectedBajaItem({ ...item, amount: Number(item.warehouse_amount) })}
                            disabled={isError}
                            className="whitespace-nowrap"
                          >
                            <ShieldAlert size={16} className="mr-1" /> {hasPermission('warehouse.dispose') || hasPermission('warehouse.waste') ? 'Dar de baja' : 'Solicitar baja'}
                          </Button>}
                          {item.inventory_source === 'SILO' && (
                            <span
                              title="Consumo directo desde Extrusión"
                              className="inline-flex min-h-8 max-w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-cyan-500/30 bg-cyan-500/10 px-3 py-1 text-[11px] font-semibold leading-tight text-cyan-700 dark:text-cyan-300"
                            >
                              <Layers size={14} aria-hidden="true" />
                              Consumo directo desde Extrusión
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          
          {/* Mobile Card View */}
          <div className="md:hidden flex flex-col gap-3 p-3 bg-secondary/5">
            {isPlaceholderData || (isLoading && !data) ? (
              <div className="py-12 text-center text-muted-foreground">
                <Loader2 className="animate-spin mx-auto mb-4" size={32} />
                {isPlaceholderData ? 'Actualizando inventario…' : 'Cargando inventario…'}
              </div>
            ) : isError && !data ? (
              <div className="py-12 text-center text-muted-foreground bg-card rounded-xl border border-border">
                Inventario no disponible. Utiliza “Reintentar” para volver a consultar.
              </div>
            ) : data?.items?.length === 0 ? (
              <div className="py-12 text-center text-muted-foreground bg-card rounded-xl border border-border">
                No se encontraron unidades en stock.
              </div>
            ) : (
              data?.items?.map((item: any, index: number) => {
                const materialId = item.material_id ?? item.material?.id;
                const itemKey = item.inventory_source === 'SILO' ? `silo-${item.silo_id}` : materialId ?? item.material?.internal_code ?? `inventory-${index}`;
                return <div key={itemKey} className="bg-card rounded-xl p-4 border border-border shadow-sm flex flex-col gap-3">
                  <div className="flex justify-between items-start gap-2">
                    <div className="flex-1 min-w-0">
                      <h4 className="font-bold text-foreground text-sm leading-tight truncate" title={item.material?.name}>
                        {item.material?.name || '---'}
                      </h4>
                      <p className="text-xs text-muted-foreground mt-0.5 truncate">{item.material?.internal_code || '---'}</p>
                      {item.inventory_source === 'SILO' && <span className="mt-1 inline-flex w-fit rounded bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-black uppercase text-cyan-600">Custodia Almacén · Consumo directo</span>}
                    </div>
                    <Badge variant="secondary" className="whitespace-nowrap shrink-0 text-[10px]">
                      {item.material?.ranking?.nomenclature || '---'}
                    </Badge>
                  </div>
                  
                  <div className="grid grid-cols-2 gap-2">
                    <div className="bg-secondary/30 p-2.5 rounded-lg flex flex-col">
                      <span className="text-[10px] text-muted-foreground font-bold uppercase tracking-wider mb-1">Cantidad Total</span>
                      <div className="flex items-baseline gap-1">
                        <span className="font-bold text-foreground text-base leading-none">{Number(item.amount).toFixed(2)} <span className="text-xs text-muted-foreground ml-0.5">{item.material?.base_unit?.code || ''}</span></span>
                      </div>
                      {item.inventory_source === 'SILO' && <p className="mt-1 text-[10px] text-muted-foreground">{item.silo?.code} · Lote(s): {item.silo?.current_lot_number || 'sin folio'}</p>}
                    </div>
                    {allowCosts && <div className="bg-secondary/30 p-2.5 rounded-lg flex flex-col">
                      <span className="text-[10px] text-muted-foreground font-bold uppercase tracking-wider mb-1">Valor Total</span>
                      <div className="flex items-baseline gap-1">
                        <span className="font-bold text-emerald-500 text-base leading-none">${Number(item.total_value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      </div>
                    </div>}
                  </div>

                  <div className="flex flex-col mt-1 border-t border-border pt-1 gap-2">
                    <Button 
                      variant="ghost" 
                      size="sm" 
                      className="w-full text-muted-foreground hover:text-foreground hover:bg-secondary/20 flex justify-between items-center px-2 py-1.5 h-auto"
                      onClick={() => setExpandedCardId(expandedCardId === itemKey ? null : itemKey)}
                    >
                      <span className="text-xs font-bold uppercase tracking-wider">Acciones</span>
                      {expandedCardId === itemKey ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                    </Button>
                    
                    {expandedCardId === itemKey && (
                      <div className="flex flex-col gap-2 pb-1 animate-in fade-in slide-in-from-top-2 duration-200">
                        {item.inventory_source !== 'SILO' && <Button variant="outline" size="sm" className="w-full justify-start h-10 bg-secondary/5" onClick={() => navigate(`/warehouse/materials/${materialId}/lotes`)} disabled={isError}>
                          <Layers size={16} className="mr-2 text-muted-foreground" /> Ver lotes
                        </Button>}
                        <Button variant="secondary" size="sm" className="w-full justify-start h-10" onClick={() => setSelectedInfoItem(item)} disabled={isError}>
                          <Info size={16} className="mr-2 text-muted-foreground" /> Detalles
                        </Button>
                        {isAdminAlm && Number(item.warehouse_amount) > 0 && (
                          <Button variant="destructive" size="sm" className="w-full justify-start h-10 bg-red-600 hover:bg-red-700 text-white" onClick={() => setSelectedBajaItem({ ...item, amount: Number(item.warehouse_amount) })} disabled={isError}>
                            <ShieldAlert size={16} className="mr-2" /> Dar de baja
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                </div>;
              })
            )}
          </div>
          

          {/* Pagination Controls */}
          {!isLoading && !isPlaceholderData && !isError && totalPages > 1 && (
            <div className="flex items-center justify-between px-4 py-3 border-t border-border bg-secondary/20">
              <span className="text-sm text-muted-foreground">
                Mostrando {((page - 1) * pageSize) + 1} a {Math.min(page * pageSize, total)} de {total}
              </span>
              <div className="flex gap-2">
                <Button 
                  variant="secondary" 
                  size="sm" 
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                  disabled={page === 1}
                >
                  Anterior
                </Button>
                <Button 
                  variant="secondary" 
                  size="sm" 
                  onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                  disabled={page === totalPages}
                >
                  Siguiente
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
      {(selectedBajaItem || resolutionRequestId || isBajaModalOpen) && (
        <BajaBottomSheet 
          item={selectedBajaItem} 
          resolutionRequestId={resolutionRequestId}
          isOpen={!!(selectedBajaItem || resolutionRequestId || isBajaModalOpen)}
          onClose={() => {
            setSelectedBajaItem(null);
            setResolutionRequestId(null);
            setIsBajaModalOpen(false);
          }}
          onSuccess={() => refetch()}
        />
      )}
      {selectedInfoItem && (
        <InfoBottomSheet 
          item={selectedInfoItem} 
          isOpen={!!selectedInfoItem}
          onClose={() => setSelectedInfoItem(null)} 
        />
      )}
      {isConsumoModalOpen && (
        <ConsumoBottomSheet 
          isOpen={isConsumoModalOpen}
          onClose={() => setIsConsumoModalOpen(false)}
          onSuccess={() => refetch()}
        />
      )}
      {isManualEntryModalOpen && (
        <ManualEntryBottomSheet 
          isOpen={isManualEntryModalOpen}
          onClose={() => setIsManualEntryModalOpen(false)}
          onSuccess={() => refetch()}
        />
      )}
    </div>
  );
};
