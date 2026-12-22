import React, { useState, useMemo, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { z } from 'zod';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useGenerateBatchMutation } from '../hooks/useGenerateBatchMutation';
import { useIdentityBatchesQuery } from '../hooks/useIdentityBatches';
import { useNavigate, Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Plus, X, Printer, TreeDeciduous, ChevronDown, ChevronUp, Package2, Send, QrCode } from '@/design-system/components/Icon/googleIconCompat';
import nomenclature from '@shared/config/nomenclature.json';
import { useAreasQuery } from '../../../qrcodes/hooks/useQrQueries';
import { useAuthStore } from '../../../../store/authStore';
import { useBottomSheetAnimation } from '../../../../hooks/useBottomSheetAnimation';
import { canManageQrBatches } from '../../../qrcodes/access/qrBatchAccess';
import { ThermalQrPrintDialog, type ThermalQrPrintTarget } from '../components/ThermalQrPrintDialog';

const generateBatchSchema = z.object({
  mainAreaId: z.string().min(1, 'Debes seleccionar un área asignada'),
  subAreaId: z.string().optional(),
  amount: z.number().min(1, 'La cantidad debe ser mayor a 0').max(50000, 'Máximo 50,000 etiquetas'),
  notes: z.string().max(500, 'Las notas del lote no pueden exceder 500 caracteres').optional(),
});

type GenerateBatchFormValues = z.infer<typeof generateBatchSchema>;

import { isAdminUser, isSupervisorUser } from '../../../../utils/authHelpers';

export function GenerateBatchPage() {
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const userRoleCode = (user?.role?.code || '').toUpperCase();
  const isAdmin = isAdminUser(user);
  const isSupervisor = isSupervisorUser(user);
  const isExtrusionSupervisor = !isAdmin && userRoleCode === 'SUPERVISOR_EXTRUSION';
  
  const isWarehouseUser = !isAdmin && !isSupervisor && (['ADMIN_ALM', 'WAREHOUSEMAN'].includes(userRoleCode) || 
                          user?.area?.code === 'ALMACEN' || 
                          user?.area?.code === 'ALM');
  const isWarehouseQrCoordinator = !isAdmin && !isSupervisor && ['ADMIN_ALM', 'ADMIN_ALMACEN'].includes(userRoleCode);
  const isExtrusionAdmin = !isAdmin && !isSupervisor && (['ADMIN_EXT', 'ADMIN_EXTRUSION'].includes(userRoleCode) || 
                           user?.area?.code === 'EXTRUSION');
  const canManageQrPrinting = canManageQrBatches(user);
  
  const mutation = useGenerateBatchMutation();
  const { data: backendAreas = [] } = useAreasQuery();
  const { data: allBatches, isLoading: loadingBatches } = useIdentityBatchesQuery();
  
  // Si es supervisor: REGLA ESTRICTA - Solo puede ver los lotes creados por él
  const batches = useMemo(() => {
    if (!allBatches) return [];
    if (isAdmin) return allBatches;
    if (isSupervisor) {
      if (isExtrusionSupervisor) {
        return allBatches.filter(b => {
          const area = String(b.areaId || b.area_code || b.area_id || b.assigned_area_id || '').toUpperCase();
          return area === 'EXT' || area === 'EXTRUSION' || area === '2';
        });
      }
      return allBatches.filter(b => {
        const bCreatorId = b.created_by || b.creator_id || b.creator?.id;
        return bCreatorId && user?.id && Number(bCreatorId) === Number(user.id);
      });
    }
    if (isWarehouseQrCoordinator) {
      // La API limita Almacén a lotes creados por este usuario y lotes de su área.
      return allBatches;
    }
    if (isWarehouseUser) {
      return allBatches.filter(b => {
        const bArea = (b.areaId || b.assignedAreaCode || b.area_code || b.area_id || '').toString().toUpperCase();
        return bArea === 'ALM' || bArea === 'ALMACEN' || bArea === '1';
      });
    }
    if (isExtrusionAdmin) {
      return allBatches.filter(b => {
        const bArea = (b.areaId || b.area_code || b.area_id || '').toString().toUpperCase();
        return bArea === 'EXT' || bArea === 'EXTRUSION' || bArea === '2';
      });
    }
    const userAreaCode = (user?.area?.code || '').toUpperCase();
    const mappedNomenclature = mapBackendAreaToNomenclature(userAreaCode);
    return allBatches.filter(b => {
      const bArea = (b.areaId || b.area_code || b.area_id || '').toString().toUpperCase();
      const bCreatorId = b.created_by || b.creator_id || b.creator?.id;
      return (
        bArea === userAreaCode ||
        bArea === mappedNomenclature ||
        (userAreaCode === 'EXTRUSION' && (bArea === 'EXT' || bArea === '2')) ||
        (bCreatorId && user?.id && Number(bCreatorId) === Number(user.id))
      );
    });
  }, [allBatches, isAdmin, isSupervisor, isExtrusionSupervisor, isWarehouseUser, isWarehouseQrCoordinator, isExtrusionAdmin, user]);

  const [expandedBatchId, setExpandedBatchId] = useState<string | null>(null);
  const [selectedTokenIds, setSelectedTokenIds] = useState<string[]>([]);
  const [thermalTarget, setThermalTarget] = useState<ThermalQrPrintTarget | null>(null);
  const expandedBatch = useMemo(() => {
    if (!expandedBatchId || !batches) return null;
    return batches.find(b => String(b.id) === String(expandedBatchId)) || null;
  }, [batches, expandedBatchId]);
  
  const loadingBatchDetails = false;

  const [isModalOpen, setIsModalOpen] = useState(false);

  const mapBackendAreaToNomenclature = (backendCode: string | undefined) => {
    if (!backendCode) return 'ALM';
    const mapping: Record<string, string> = {
      'ALMACEN': 'ALM',
      'EXTRUSION': 'EXT',
      'TELARES': 'CON',
      'GLOBO': 'GLB',
      'LAMINADO': 'LAM',
      'CORTE': 'COR',
    };
    return mapping[backendCode] || 'ALM';
  };

  const defaultArea = isAdmin 
    ? nomenclature.areas[0].id 
    : mapBackendAreaToNomenclature(user?.area?.code || user?.role?.area?.code || (userRoleCode.includes('TELARES') ? 'TELARES' : userRoleCode.includes('EXTRUSION') ? 'EXTRUSION' : 'ALMACEN'));
  const defaultSubArea = isAdmin ? (nomenclature.areas[0].subcategories[0]?.id || '') : (user?.subarea?.code || '');

  const { register, handleSubmit, watch, formState: { errors }, reset } = useForm<GenerateBatchFormValues>({
    resolver: zodResolver(generateBatchSchema),
    defaultValues: {
      mainAreaId: defaultArea,
      subAreaId: defaultSubArea,
      amount: 1,
      notes: '',
    }
  });

  const selectedMainAreaId = watch('mainAreaId');
  const selectedSubAreaId = watch('subAreaId');
  const notesLength = (watch('notes') || '').length;

  const availableAreas = useMemo(() => {
    if (isWarehouseQrCoordinator) {
      const knownPrefixes: Record<string, string> = {
        ALMACEN: 'ALM', EXTRUSION: 'EXT', TELARES: 'CON', GLOBO: 'GLB',
        LAMINADO: 'LAM', CORTE: 'COR', CONFECCION: 'CON', IMPRENTA: 'IMP',
        PEGADO: 'PEG', ENSAMBLADO: 'ENS', ETIQUETADO: 'ETI', DOBLADO: 'DOB',
        PRENSADO: 'PRE', EMBARQUE: 'EMB',
      };
      const activeAreas = backendAreas.filter((area: any) => area.is_active !== false);
      const options = activeAreas.map((area: any) => {
        const code = String(area.code || '').toUpperCase();
        const id = knownPrefixes[code] || code.replace(/[^A-Z0-9]/g, '').slice(0, 3) || String(area.id);
        const template = nomenclature.areas.find((item: any) => item.id === id);
        return { id, code, name: area.name, subcategories: template?.subcategories || [] };
      });
      return options.filter((option: any, index: number) => options.findIndex((candidate: any) => candidate.id === option.id) === index);
    }
    if (isWarehouseUser) {
      return nomenclature.areas.filter(a => a.id === 'ALM');
    }
    if (isExtrusionAdmin || isExtrusionSupervisor) {
      return nomenclature.areas.filter(a => a.id === 'EXT');
    }
    return nomenclature.areas;
  }, [backendAreas, isWarehouseUser, isWarehouseQrCoordinator, isExtrusionAdmin, isExtrusionSupervisor]);
  const availableSubcategories = useMemo(() => {
    if (selectedMainAreaId === 'EXT') {
      const extArea = availableAreas.find(a => a.id === 'EXT');
      return extArea?.subcategories.filter(sub => sub.id === 'MEZ') || [];
    }
    return [];
  }, [selectedMainAreaId, availableAreas]);

  React.useEffect(() => {
    // Automatically reset subAreaId when mainAreaId changes so we don't submit ghost values
    const validSubArea = availableSubcategories.length > 0 ? availableSubcategories[0].id : '';
    reset(formValues => ({
      ...formValues,
      subAreaId: validSubArea
    }));
  }, [selectedMainAreaId, availableSubcategories, reset]);

  const getSubcategoryData = (id: string) => {
    for (const area of nomenclature.areas) {
      const sub = area.subcategories.find(s => s.id === id);
      if (sub) return { ...sub, areaName: area.name, areaId: area.id };
    }
    return null;
  };

  const onSubmit = (data: GenerateBatchFormValues) => {
    mutation.mutate({
      mainAreaId: data.mainAreaId,
      backendAreaCode: availableAreas.find((area: any) => area.id === data.mainAreaId)?.code,
      areaId: data.subAreaId || data.mainAreaId,
      nomenclature_prefix: `${data.mainAreaId}${data.subAreaId ? `-${data.subAreaId}` : ''}`,
      amount: data.amount,
      notes: data.notes?.trim() || undefined,
      plantId: 'MTY',
      tokenType: 'QR' as any,
      requestedBy: user?.first_name ? `${user.first_name} ${user.last_name || ''}`.trim() : 'admin'
    }, {
      onSuccess: async (responseData: any) => {
        handleCloseModal();
        reset();
        toast.success('✨ Lote generado exitosamente');
        if (responseData?.batch?.id) {
          setThermalTarget({
            kind: 'batch',
            id: String(responseData.batch.id),
            title: String(responseData.batch.batch_code || 'Lote QR recién generado'),
          });
        }
      },
      onError: (error: any) => {
        toast.error('Error al generar el lote: ' + (error?.message || 'Desconocido'));
        console.error(error);
      }
    });
  };

  const onErrorForm = (errors: any) => {
    toast.error('Error de validación: ' + Object.keys(errors).join(', '));
  };

  const handleReprint = () => {
    if (!expandedBatch || !expandedBatch.tokens.length) {
      toast.error('No hay códigos QR para imprimir en este lote.');
      return;
    }
    if (expandedBatch.tokens.length > 500) {
      toast.error('Este lote supera 500 etiquetas por PDF. Selecciona un grupo de hasta 500 etiquetas.');
      return;
    }
    setThermalTarget({ kind: 'batch', id: expandedBatch.id, title: expandedBatch.batchNumber });
  };

  const handlePrintSelected = () => {
    if (!expandedBatch || !selectedTokenIds.length) {
      toast.error('Selecciona uno o más QR del lote.');
      return;
    }

    setThermalTarget({ kind: 'multiple', uuids: selectedTokenIds, title: `Selección de ${selectedTokenIds.length} QR` });
  };

  const handlePrintSingle = (tokenId: string, qrCode: string) => {
    setThermalTarget({ kind: 'single', uuid: tokenId, title: qrCode });
  };

  const handleTraceability = (tokenId: string) => {
    navigate(`/traceability/genealogy?tokenId=${tokenId}`);
  };

  const toggleExpand = (batchId: string) => {
    setSelectedTokenIds([]);
    setExpandedBatchId(prev => prev === batchId ? null : batchId);
  };

  const toggleTokenSelection = (tokenId: string) => {
    setSelectedTokenIds((current) => {
      if (current.includes(tokenId)) return current.filter((item) => item !== tokenId);
      if (current.length >= 500) {
        toast.error('El PDF admite hasta 500 etiquetas. Descarga este grupo y luego selecciona el siguiente.');
        return current;
      }
      return [...current, tokenId];
    });
  };

  const handleSelectBatchTokens = () => {
    if (!expandedBatch) return;
    const selectable = expandedBatch.tokens.slice(0, 500).map((token: any) => token.tokenId);
    const currentIsSelectableSet = selectedTokenIds.length === selectable.length
      && selectable.every((id: string) => selectedTokenIds.includes(id));
    if (currentIsSelectableSet) {
      setSelectedTokenIds([]);
      return;
    }
    setSelectedTokenIds(selectable);
    if (expandedBatch.tokens.length > 500) {
      toast.info('Se seleccionaron las primeras 500 etiquetas. Puedes imprimirlas por grupos.');
    }
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
  };

  const {
    isRendered,
    animateIn,
    sheetRef,
    currentY,
    handlers
  } = useBottomSheetAnimation(isModalOpen, 400);

  return (
    <div className="space-y-4 px-4 sm:px-6 md:px-8 pt-2 pb-4 md:pb-6 pb-32 sm:pb-12 overflow-x-hidden flex flex-col">
      
      {/* HEADER ROW */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 mb-2 sm:mb-4 w-full">
        <div className="flex-1 w-full min-w-[250px]">
          <h1 className="text-3xl font-black text-foreground tracking-tight">Centro de Identidad</h1>
          <p className="text-muted-foreground font-semibold mt-1 text-sm">Gestiona y genera lotes de QRs para trazabilidad.</p>
        </div>
        {canManageQrPrinting && <button
          onClick={() => setIsModalOpen(true)}
          className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold shadow-sm w-full md:w-auto shrink-0 h-12 px-6 rounded-md transition-colors flex items-center justify-center gap-2 text-sm"
        >
          <Plus size={18} />
          Generar Nuevo Lote
        </button>}
      </div>

      {/* BATCH LIST MAIN AREA (SPLIT SCREEN MASTER-DETAIL) */}
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-2 mb-2">
          <Package2 size={24} className="text-muted-foreground" />
          <h2 className="text-xl font-black text-foreground tracking-tight">
            Lotes {isAdmin ? 'Generados' : isWarehouseQrCoordinator ? 'generados y solicitados' : 'de mi Área'}
          </h2>
        </div>
        
        <div className="w-full">
          {loadingBatches ? (
            <div className="py-12 text-center text-muted-foreground animate-pulse">Cargando lotes...</div>
          ) : batches && batches.length > 0 ? (
            <div className="flex flex-col lg:flex-row gap-6 items-start w-full">
              
              {/* MASTER LIST (LEFT PANE) */}
              <div className={`w-full lg:w-1/3 xl:w-1/4 shrink-0 space-y-4 lg:max-h-[calc(100vh-250px)] lg:overflow-y-auto pr-2 ${expandedBatchId ? 'hidden lg:block' : 'block'}`}>
                {batches.map(batch => {
                  const isExpanded = expandedBatchId === batch.id;
                  const subData = getSubcategoryData(batch.areaId);
                  
                  return (
                    <div 
                      key={batch.id} 
                      onClick={() => toggleExpand(batch.id)}
                      className={`border rounded-lg overflow-hidden transition-all duration-200 cursor-pointer ${
                        isExpanded 
                          ? 'border-primary ring-1 ring-primary shadow-md bg-card/90' 
                          : 'border-border bg-card hover:bg-muted/50 shadow-sm'
                      }`}
                    >
                      <div className="flex flex-col p-4 gap-3">
                        <div className="flex items-center gap-3 min-w-0 w-full">
                          <div className={`p-2 rounded-md shrink-0 ${isExpanded ? 'bg-primary text-primary-foreground' : 'bg-primary/10 text-primary'}`}>
                            <Printer size={20} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <h3 className="font-semibold text-foreground truncate">{batch.batchNumber}</h3>
                            <p className="text-xs text-muted-foreground truncate">
                              {batch.generatedAmount} etiquetas • {new Date(batch.generatedAt).toLocaleDateString()}
                            </p>
                          </div>
                        </div>
                        
                        <div className="flex items-center gap-3 w-full border-t border-border pt-3">
                          <span className="px-3 py-1 bg-secondary text-secondary-foreground text-xs font-medium rounded-full flex items-center gap-2 truncate max-w-full">
                            {subData && (
                              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: subData.color }}></span>
                            )}
                            <span className="truncate">{subData ? `${subData.areaName} - ${subData.name}` : batch.assignedAreaName || batch.areaId}</span>
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* DETAIL PANE (RIGHT PANE) */}
              <div className={`w-full lg:flex-1 ${expandedBatchId ? 'block animate-in fade-in slide-in-from-right-8 duration-300' : 'hidden lg:flex flex-col items-center justify-center p-12 border-2 border-dashed border-border rounded-xl bg-card/30 min-h-[500px]'}`}>
                {expandedBatchId ? (
                  <div className="bg-card rounded-xl border border-border shadow-sm p-6 w-full lg:min-h-[calc(100vh-250px)]">
                    
                    <div className="flex items-center gap-2 mb-6 lg:hidden">
                      <button 
                        onClick={() => toggleExpand(expandedBatchId)} 
                        className="text-muted-foreground p-2 -ml-2 rounded-md hover:bg-muted bg-muted/50"
                      >
                        Volver a la lista
                      </button>
                    </div>

                    {loadingBatchDetails ? (
                      <div className="py-12 text-center text-muted-foreground animate-pulse">Obteniendo detalles del lote...</div>
                    ) : expandedBatch ? (
                      <div className="flex flex-col gap-8 h-full">
                        
                        {/* Batch Info */}
                        <div className="flex flex-col xl:flex-row gap-8">
                          <div className="flex-1">
                            <h4 className="font-bold text-foreground text-sm mb-4 border-b border-border pb-2 uppercase tracking-wider flex justify-between items-center">
                              <span>Detalles del Lote</span>
                              <span className="bg-primary/10 text-primary px-2 py-1 rounded text-xs">{expandedBatch.batchNumber}</span>
                            </h4>
                            <div className="space-y-3 text-sm text-muted-foreground bg-muted/20 p-4 rounded-lg border border-border/50">
                              <div className="flex justify-between items-center border-b border-border/50 pb-2">
                                <span>Área / Subcategoría:</span>
                                <strong className="text-foreground text-right ml-4">
                                  {getSubcategoryData(expandedBatch.areaId) ? `${getSubcategoryData(expandedBatch.areaId)?.areaName} - ${getSubcategoryData(expandedBatch.areaId)?.name}` : expandedBatch.assignedAreaName || expandedBatch.areaId}
                               </strong>
                              </div>
                              <div className="flex justify-between items-center border-b border-border/50 pb-2">
                                <span>Generado por:</span>
                                <strong className="text-foreground text-right ml-4">{expandedBatch.requestedBy}</strong>
                              </div>
                              <div className="flex justify-between items-center">
                                <span>Total QRs Generados:</span>
                                <strong className="text-foreground font-mono bg-background px-2 py-0.5 rounded border border-border text-right ml-4">{expandedBatch.generatedAmount}</strong>
                              </div>
                            </div>
                          </div>

                          <div className="flex flex-col justify-end xl:w-64 pt-6 xl:pt-0 shrink-0">
                            <p className="mb-3 text-xs text-muted-foreground">Formato estándar DK-2205, ajustable en la vista previa.</p>
                            {canManageQrPrinting && <button
                              onClick={handleReprint}
                              className="w-full flex items-center justify-center gap-2 bg-secondary hover:bg-secondary/80 text-secondary-foreground font-bold py-3 px-4 rounded-lg transition-colors border border-border shadow-sm"
                            >
                              <Printer size={18} />
                              Reimprimir Lote Completo
                            </button>}
                          </div>
                        </div>

                        {/* Tokens View */}
                        <div className="bg-background rounded-lg border border-border overflow-hidden flex flex-col flex-1 min-h-[300px]">
                          <div className="bg-muted/50 p-3 border-b border-border font-bold text-sm flex justify-between items-center">
                            <span>Códigos Físicos del Lote</span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={handleSelectBatchTokens}
                                disabled={!canManageQrPrinting || expandedBatch.tokens.length === 0}
                                className="min-h-10 rounded-md border border-border px-3 text-xs font-bold text-foreground disabled:opacity-50"
                              >
                                {selectedTokenIds.length > 0 && selectedTokenIds.length === Math.min(500, expandedBatch.tokens.length) ? 'Quitar selección' : 'Seleccionar etiquetas'}
                              </button>
                              <button
                                type="button"
                                onClick={handlePrintSelected}
                                disabled={!canManageQrPrinting || !selectedTokenIds.length}
                                className="min-h-10 rounded-md bg-primary px-3 text-xs font-bold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                Imprimir seleccionados ({selectedTokenIds.length})
                              </button>
                              <span className="bg-background px-2 py-0.5 rounded-full border border-border text-xs">{expandedBatch.tokens.length} unidades</span>
                            </div>
                          </div>
                          {expandedBatch.tokens.length > 0 && (
                            <div className="border-b border-border bg-muted/20 p-4 text-sm font-medium text-muted-foreground">
                              La vista previa a escala y el perfil 62 × 45/55/62 mm se abren antes de descargar el PDF.
                              El contenido mostrado allí coincide con el QR cifrado del archivo.
                            </div>
                          )}
                          <div className="overflow-y-auto p-4 flex-1">
                            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                              {expandedBatch.tokens.map((token: any) => (
                                <div key={token.tokenId} className="flex flex-col p-4 rounded-xl border border-border/60 bg-card hover:border-primary/50 transition-colors shadow-sm gap-4 group">
                                  {canManageQrPrinting && <label className="flex min-h-10 items-center gap-2 text-sm font-bold text-foreground">
                                    <input
                                      type="checkbox"
                                      checked={selectedTokenIds.includes(token.tokenId)}
                                      onChange={() => toggleTokenSelection(token.tokenId)}
                                      className="size-5 accent-primary"
                                      aria-label={`Seleccionar QR ${token.industrialCode}`}
                                    />
                                    Seleccionar etiqueta
                                  </label>}
                                  
                                  {/* Vista previa del QR físico */}
                                  <div className="flex gap-4 items-center">
                                    <div className="flex size-20 shrink-0 flex-col items-center justify-center gap-1 rounded-lg border border-border bg-background text-muted-foreground" aria-label="El QR cifrado se muestra en la vista previa de impresión">
                                      <QrCode size={34} aria-hidden="true" />
                                      <span className="text-center text-[9px] font-bold">QR cifrado</span>
                                    </div>
                                    
                                    <div className="flex-1 min-w-0 flex flex-col justify-center">
                                      <p className="font-mono text-[13px] sm:text-sm font-bold break-all text-foreground group-hover:text-primary transition-colors">{token.industrialCode}</p>
                                      <div className="mt-1.5">
                                        <span className={`inline-flex px-2 py-0.5 text-[10px] font-bold rounded-full uppercase tracking-wider ${
                                          token.status === 'UNASSIGNED' ? 'bg-blue-500/10 text-blue-500 border border-blue-500/20' : 
                                          'bg-emerald-500/10 text-emerald-500 border border-emerald-500/20'
                                        }`}>
                                          {token.status}
                                        </span>
                                      </div>
                                    </div>
                                  </div>
                                  
                                  {/* Trazabilidad & Print Actions */}
                                  <div className={`grid gap-2 w-full mt-auto pt-3 border-t border-border/50 ${token.status !== 'UNASSIGNED' ? 'grid-cols-2' : 'grid-cols-1'}`}>
                                    {token.status !== 'UNASSIGNED' && (
                                      <button 
                                        onClick={() => handleTraceability(token.industrialCode)}
                                        className="w-full flex items-center justify-center gap-1.5 bg-primary/10 hover:bg-primary/20 text-primary font-bold py-2 px-2 rounded-md text-[11px] transition-colors"
                                      >
                                        <TreeDeciduous size={14} className="shrink-0" />
                                        <span>Trazabilidad</span>
                                      </button>
                                    )}
                                    {canManageQrPrinting && <button
                                      onClick={() => handlePrintSingle(token.tokenId, token.industrialCode)}
                                      className="w-full flex items-center justify-center gap-1.5 bg-secondary/50 hover:bg-secondary text-secondary-foreground font-bold py-2 px-2 rounded-md text-[11px] transition-colors"
                                    >
                                      <Printer size={14} className="shrink-0" />
                                      <span>Imprimir</span>
                                    </button>}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>

                      </div>
                    ) : (
                      <div className="py-8 text-center text-destructive text-sm">Error al cargar los detalles.</div>
                    )}
                  </div>
                ) : (
                  <>
                    <Package2 size={56} className="opacity-10 mb-4 text-primary" />
                    <h3 className="text-lg font-bold text-foreground mb-1">Ningún lote seleccionado</h3>
                    <p className="text-muted-foreground text-center max-w-sm">
                      Selecciona un lote de la lista izquierda para visualizar su genealogía y los códigos QR generados.
                    </p>
                  </>
                )}
              </div>

            </div>
          ) : (
            <div className="h-full flex flex-col items-center justify-center text-muted-foreground border-2 border-dashed border-border rounded-lg p-12 bg-card/30">
              <Package2 size={48} className="opacity-20 mb-4" />
              <p className="text-center font-medium">No hay lotes {isAdmin ? 'generados' : 'asignados a tu área'} aún.</p>
            </div>
          )}
        </div>
      </div>

      {/* GENERATE / REQUEST BATCH BOTTOM SHEET */}
      {isRendered && createPortal(
        <div 
          data-keyboard-aware-overlay=""
          className={`fixed inset-0 z-[10000] flex flex-col justify-end transition-opacity duration-400 ease-[cubic-bezier(0.32,0.72,0,1)] sm:items-center sm:justify-center sm:p-4 ${animateIn ? 'opacity-100' : 'opacity-0'}`}
          style={{ isolation: 'isolate' }}
        >
          <div 
            className="absolute inset-0 bg-black/50 backdrop-blur-sm" 
            onClick={handleCloseModal}
            aria-hidden="true"
          />
          <div 
            ref={sheetRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="generate-batch-title"
            data-keyboard-aware-panel=""
            className={`relative z-[10001] w-full sm:max-w-3xl bg-card rounded-t-3xl border-t border-border flex min-h-0 flex-col overflow-hidden max-h-[calc(100dvh-0.25rem)] transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] transform sm:rounded-2xl sm:border sm:max-h-[calc(100dvh-2rem)] ${animateIn && currentY === 0 ? 'translate-y-0' : 'translate-y-full sm:translate-y-4'}`}
            style={{ transform: currentY > 0 ? `translateY(${currentY}px)` : undefined }}
          >
            {/* Drag Handle */}
            <div 
              className="w-full pt-3 pb-2 flex justify-center items-center touch-none bg-card sm:hidden"
              onTouchStart={handlers.onTouchStart}
              onTouchMove={handlers.onTouchMove}
              onTouchEnd={() => handlers.onTouchEnd(handleCloseModal)}
            >
              <div className="w-12 h-1.5 bg-muted rounded-full" />
            </div>

            <div className="flex shrink-0 justify-between items-center gap-3 px-4 pb-4 sm:px-6 border-b border-border bg-card">
              <h3 id="generate-batch-title" className="font-bold text-lg text-primary flex min-w-0 items-center gap-2">
                <Plus size={20} className="text-primary" />
                Generar Nuevo Lote
              </h3>
              <button 
                type="button"
                aria-label="Cerrar generación de lote"
                onClick={handleCloseModal}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground hover:bg-secondary rounded-xl transition-colors bg-secondary/50"
              >
                <X size={18} />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6 bg-background">
              <form id="generateBatchForm" onSubmit={handleSubmit(onSubmit, onErrorForm)} className="flex flex-col gap-6">
                
                <div className="grid min-w-0 grid-cols-1 gap-6 sm:grid-cols-[minmax(0,1fr)_8rem]">
                  {/* Campos del Formulario */}
                  <div className="min-w-0 space-y-4">
                    <div className="space-y-1">
                      <label className="text-sm font-bold text-foreground ml-1">Área Asignada</label>
                      <select 
                        {...register('mainAreaId')} 
                        disabled={!isAdmin && !isWarehouseQrCoordinator}
                        className="w-full bg-card border border-border rounded-xl px-4 py-3 text-sm text-foreground focus:ring-2 focus:ring-primary outline-none disabled:opacity-50 shadow-sm"
                      >
                        {availableAreas.map(area => (
                          <option key={area.id} value={area.id}>
                            {area.name} ({area.id})
                          </option>
                        ))}
                      </select>
                      {errors.mainAreaId && <span className="text-xs text-destructive ml-1">{errors.mainAreaId.message}</span>}
                    </div>

                    {availableSubcategories.length > 0 && (
                      <div className="space-y-1">
                        <label className="text-sm font-bold text-foreground ml-1">Subárea (Opcional)</label>
                        <select 
                          {...register('subAreaId')} 
                          className="w-full bg-card border border-border rounded-xl px-4 py-3 text-sm text-foreground focus:ring-2 focus:ring-primary outline-none shadow-sm"
                        >
                          <option value="">-- Sin subárea --</option>
                          {availableSubcategories.map(sub => (
                            <option key={sub.id} value={sub.id}>
                              {sub.name} ({sub.id})
                            </option>
                          ))}
                        </select>
                        {errors.subAreaId && <span className="text-xs text-destructive ml-1">{errors.subAreaId.message}</span>}
                      </div>
                    )}

                    <div className="space-y-1">
                      <label className="text-sm font-bold text-foreground ml-1">Cantidad a generar</label>
                      <input 
                        type="number" 
                        min="1"
                        max="50000"
                        {...register('amount', { valueAsNumber: true })} 
                        onKeyDown={(e) => {
                          if (e.key === '-' || e.key === 'e' || e.key === '+' || e.key === '.') {
                            e.preventDefault();
                          }
                        }}
                        className="w-full bg-card border border-border rounded-xl px-4 py-3 text-sm text-primary font-bold focus:ring-2 focus:ring-primary outline-none shadow-inner" 
                        placeholder="Ej. 100"
                      />
                      {errors.amount && <span className="text-xs text-destructive ml-1">{errors.amount.message}</span>}
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="generate-batch-notes" className="text-sm font-bold text-foreground ml-1">Notas del lote <span className="font-medium text-muted-foreground">(Opcional)</span></label>
                      <textarea
                        id="generate-batch-notes"
                        {...register('notes')}
                        maxLength={500}
                        rows={3}
                        aria-describedby="generate-batch-notes-hint generate-batch-notes-count"
                        aria-invalid={Boolean(errors.notes)}
                        className="w-full resize-y rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground shadow-sm outline-none focus:ring-2 focus:ring-primary"
                        placeholder="Marcador TEST_ONLY, namespace o referencia del lote"
                      />
                      <div className="flex justify-between gap-3 px-1 text-xs text-muted-foreground">
                        <span id="generate-batch-notes-hint">Máximo 500 caracteres.</span>
                        <span id="generate-batch-notes-count" aria-live="polite">{notesLength}/500</span>
                      </div>
                      {errors.notes && <span role="alert" className="text-xs text-destructive ml-1">{errors.notes.message}</span>}
                    </div>
                  </div>

                  {/* Previsualizador */}
                  <div className="flex flex-row items-center justify-center gap-4 sm:w-32 sm:flex-col sm:justify-start sm:pt-6">
                    <div className="flex min-h-28 max-w-40 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-background px-4 py-3 text-center">
                      <span className="text-xs font-black uppercase tracking-wide text-foreground">Etiqueta QR</span>
                      <span className="text-xs font-medium text-muted-foreground">La identidad se asigna al confirmar el lote.</span>
                    </div>
                  </div>
                </div>
                
              </form>
            </div>

            {/* Footer actions fixed at bottom */}
            <div className="sticky bottom-0 z-10 flex shrink-0 gap-3 border-t border-border bg-card p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] shadow-[0_-4px_6px_-1px_rgba(0,0,0,0.05)] sm:p-4">
              <button 
                type="button"
                onClick={handleCloseModal}
                className="flex-1 bg-secondary hover:bg-secondary/80 text-secondary-foreground font-bold py-4 rounded-xl transition-colors"
              >
                Cancelar
              </button>
              <button 
                type="submit" 
                form="generateBatchForm"
                disabled={mutation.isPending}
                className="flex-[1.5] bg-primary hover:bg-primary/90 text-primary-foreground font-bold py-4 rounded-xl transition-colors disabled:opacity-70 flex justify-center items-center gap-2 shadow-md"
              >
                {mutation.isPending ? 'Procesando...' : 'Generar Lote'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      <ThermalQrPrintDialog target={thermalTarget} onClose={() => setThermalTarget(null)} />

    </div>
  );
}
