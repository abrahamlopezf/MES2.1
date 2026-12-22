import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input, Badge, Icon } from '@/design-system';
import { apiClient } from '@/core/api/apiClient';
import { getClientAllowedExtruders, getClientFormulaKind, isClientFormula } from '@/modules/extrusion/domain/clientFormulaRules';
import { getFormulaColorLabel } from '@/modules/extrusion/domain/colorRules';
import { useFormulas, useFormulaDetails, fetchWipChildQr, useMixFormula } from '../../../extrusion/hooks/useExtrusionMixing';
import { useExtruderQueuesQuery, usePtiProductsQuery } from '../../../extrusion/hooks/useExtrusionFloorQueries';
import { CameraScanner } from '@/design-system/components/scanner-overlay/CameraScanner';
import { CreateConsumptionOrderModal, PreloadedOdcItem } from '../../../warehouse/presentation/components/CreateConsumptionOrderModal';
import { MixContainersPrintModal, MixResultData } from './MixContainersPrintModal';
import { sendBrowserNotification } from '@/core/notifications/browserNotifications';
import { useAuthStore } from '@/store/authStore';
import { canViewCosts } from '@/utils/authHelpers';

// Helpers de validación de materiales de Polipropileno
export const isPpMaterial = (item: any) => {
  const name = (item?.material_name || item?.material?.name || item?.name || '').toUpperCase();
  const code = (item?.material_code || item?.material?.material_code || item?.material?.internal_code || item?.internal_code || '').toUpperCase();
  return name.trim().startsWith('POLIPROPILENO') || name.trim() === 'PP' || name.trim().startsWith('PP ') || code.trim().startsWith('MP-PP');
};

export const isPpBMaterial = (item: any) => {
  const name = (item?.material_name || item?.material?.name || item?.name || '').toUpperCase();
  const code = (item?.material_code || item?.material?.material_code || item?.internal_code || '').toUpperCase();
  return Boolean(item?.is_restricted) || name.includes('POLIPROPILENO (B)') || name.includes('PP-B') || name.includes('PP B') || code.includes('PP-B');
};

const getWarehousePackageAvailableKg = (item: any) => {
  const eligibleIds = new Set((item?.allowed_material_ids || [item?.material_id]).map(Number));
  return Number((item?.eligible_materials || [])
    .filter((candidate: any) => eligibleIds.has(Number(candidate.material_id)))
    .reduce((sum: number, candidate: any) => sum + Number(candidate.warehouse_package_available_kg || 0), 0)
    .toFixed(3));
};
const getPpWipCoverageKg = (item: any) => Number((Number(item?.available_wip_kg || 0) + Number(item?.previously_consumed_wip_kg || 0)).toFixed(3));
const getRemainingPpDemandKg = (item: any) => Number(Math.max(0, Number(item?.required_quantity || 0) - Number(item?.previously_consumed_silo_kg || 0)).toFixed(3));

interface MixingTerminalFormProps {
  ticket?: any;
  onSuccess?: () => void;
  onCancel?: () => void;
}

interface ScannedInput {
  qr_code: string;
  quantity: number;
  material_id?: number;
  material_name?: string;
  material_code?: string;
}

export const MixingTerminalForm: React.FC<MixingTerminalFormProps> = ({
  ticket,
  onSuccess,
  onCancel
}) => {
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const allowCosts = canViewCosts(user);
  const { data: rawFormulas, isLoading: loadingFormulas } = useFormulas();
  const { data: queueGroups = [] } = useExtruderQueuesQuery();
  const {
    data: registeredPtis = [],
    isLoading: loadingRegisteredPtis,
    isError: registeredPtisError,
    refetch: refetchRegisteredPtis,
  } = usePtiProductsQuery({ is_active: true });
  const mutation = useMixFormula();
  const queryClient = useQueryClient();
  const [pausedPreparationId, setPausedPreparationId] = useState<number | null>(null);
  const [consumedQrCodes, setConsumedQrCodes] = useState<Set<string>>(new Set());
  const pauseRequestInFlight = useRef(false);
  const { data: pausedDrafts = [], refetch: refetchPausedDrafts } = useQuery({
    queryKey: ['extrusion', 'mix-drafts'],
    queryFn: async () => {
      const response: any = await apiClient.get('/extrusion/mix-drafts');
      const data = response?.data?.data ?? response?.data ?? [];
      return Array.isArray(data) ? data : [];
    },
    refetchInterval: 10000,
    refetchOnWindowFocus: 'always',
  });

  // Catálogo de extrusoras y fórmulas compatibles; los silos se consultan aparte para el mezclador.
  const { data: machinesData } = useQuery({
    queryKey: ['extrusion', 'machines'],
    queryFn: async () => {
      const res = await apiClient.get('/extrusion/machines');
      return res.data?.data || res.data || [];
    }
  });

  // Consulta de Silos disponibles en planta (suministran a la Mezcladora)
  const { data: silosData = [] } = useQuery({
    queryKey: ['warehouse', 'silos', 'extrusion-feed'],
    queryFn: async () => {
      const res = await apiClient.get('/warehouse/silos', { params: { purpose: 'EXTRUSION' } });
      return res.data?.data || res.data || [];
    },
    refetchInterval: 2500,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: 'always',
  });

  const machines: any[] = Array.isArray(machinesData) ? machinesData : [];
  const formulas: any[] = Array.isArray(rawFormulas)
    ? rawFormulas.filter((formula: any) => isClientFormula(formula.code) || Number(formula.id) === Number(ticket?.formula_id))
    : [];
  const silos: any[] = Array.isArray(silosData) ? silosData : [];

  const [formulaId, setFormulaId] = useState('');
  const [mixingStep, setMixingStep] = useState<1 | 2>(1);
  const [selectedColor, setSelectedColor] = useState('');
  // 1. Selector de QRs para dividir un solo lote total entre N contenedores.
  const [containerCount, setContainerCount] = useState<number>(1);
  const [containerQrCodes, setContainerQrCodes] = useState<string[]>(['']);
  const [containerScanIndex, setContainerScanIndex] = useState<number | null>(null);
  const [isValidatingContainerQr, setIsValidatingContainerQr] = useState(false);
  // 2. Extrusora seleccionada (sugerida automáticamente según compatibilidad y restricciones)
  const [selectedExtruderId, setSelectedExtruderId] = useState<number | 'AUTO'>('AUTO');

  // Modal para imprimir etiquetas QR generadas de los N contenedores
  const [mixResultModalData, setMixResultModalData] = useState<MixResultData | null>(null);
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false);
  const [isAdminApprovalOpen, setIsAdminApprovalOpen] = useState(false);
  const [approvalIdentifier, setApprovalIdentifier] = useState('');
  const [approvalPassword, setApprovalPassword] = useState('');
  const [approvalError, setApprovalError] = useState('');
  const [isApprovingMix, setIsApprovingMix] = useState(false);
  const [pendingMixPayload, setPendingMixPayload] = useState<any>(null);

  const [isMixingCameraOpen, setIsMixingCameraOpen] = useState(false);
  const [notes, setNotes] = useState('');

  // WIP y disponibilidad se consultan por el área Extrusión resuelta en backend.
  const { data: formulaDetails, isLoading: loadingDetails, isError: formulaDetailsError, refetch: refetchFormulaDetails } = useFormulaDetails(formulaId, pausedPreparationId);

  const formulaItems: any[] = formulaDetails?.items || [];

  const selectedFormula = formulas.find((f: any) => String(f.id) === String(formulaId));
  const formulaColorOptions = useMemo(() => {
    if (!selectedFormula) return [];
    const formulaColor = getFormulaColorLabel(selectedFormula);
    return formulaColor ? [formulaColor] : [];
  }, [selectedFormula]);

  useEffect(() => {
    setContainerQrCodes((current) => Array.from({ length: containerCount }, (_, index) => current[index] || ''));
  }, [containerCount]);

  // Estado para modal de Orden de Consumo (ODC) hacia Almacén con insumos precargados
  const [isOdcModalOpen, setIsOdcModalOpen] = useState(false);
  const [odcInitialItems, setOdcInitialItems] = useState<PreloadedOdcItem[]>([]);
  const [odcInitialNotes, setOdcInitialNotes] = useState('');

  // Insumos escaneados en este lote
  const [inputs, setInputs] = useState<ScannedInput[]>([]);

  // Estado del modal / panel de escaneo de QR Hijo
  const [isScanModalOpen, setIsScanModalOpen] = useState(false);
  const [targetMaterialForScan, setTargetMaterialForScan] = useState<{
    id: number;
    ingredient_id?: number;
    allowed_material_ids?: number[];
    name: string;
    required: number;
    pending: number;
    suggested_fifo_qr?: string | null;
    suggested_fifo_amount?: number | null;
    fifo_qrs?: any[];
  } | null>(null);

  const [scannedQrInput, setScannedQrInput] = useState('');
  const [isValidatingQr, setIsValidatingQr] = useState(false);
  const [recognizedChildQr, setRecognizedChildQr] = useState<{
    qr_code: string;
    material_id: number;
    material_name: string;
    material_code: string;
    available_amount: number;
    unit: string;
  } | null>(null);
  const [customDoseQty, setCustomDoseQty] = useState<number | ''>('');
  const [scanError, setScanError] = useState<string | null>(null);

  useEffect(() => {
    // No elegir una fórmula hasta que ambos catálogos estén listos; si el PTI
    // tarda más, evitar dejar seleccionada una fórmula sin vínculo por defecto.
    if (!ticket && (loadingFormulas || loadingRegisteredPtis || registeredPtisError)) return;
    if (ticket) {
      setFormulaId(ticket.formula_id ? String(ticket.formula_id) : '');
      const ticketFormula = formulas.find((formula: any) => Number(formula.id) === Number(ticket.formula_id));
      setSelectedColor(getFormulaColorLabel(ticketFormula) || '');
      setNotes(`Atendiendo solicitud: ${ticket.folio}`);
    } else if (formulas.length > 0) {
      const linkedFormulas = formulas.filter((formula: any) =>
        registeredPtis.some((pti: any) => Number(pti.formula_id) === Number(formula.id))
      );
      const currentFormula = formulas.find((formula: any) => String(formula.id) === String(formulaId));
      const selectedFormula = currentFormula && linkedFormulas.some((formula: any) => Number(formula.id) === Number(currentFormula.id))
        ? currentFormula
        : linkedFormulas[0] || (currentFormula ? null : formulas[0]);
      if (selectedFormula && String(selectedFormula.id) !== String(formulaId)) {
        setFormulaId(String(selectedFormula.id));
        setSelectedColor(getFormulaColorLabel(selectedFormula) || '');
      }
    }
  }, [ticket, formulas, registeredPtis, formulaId, loadingFormulas, loadingRegisteredPtis, registeredPtisError]);
  const hasLinkedActivePti = Boolean(selectedFormula && registeredPtis.some((pti: any) =>
    Number(pti.formula_id) === Number(selectedFormula.id)
  ));
  const batchTargetKg = Number(formulaDetails?.batch_size_kg || selectedFormula?.batch_size_kg || 500);

  // Las fórmulas F-EXT-1 son exclusivas de la 1; el resto del catálogo del
  // cliente puede correrse en cualquier otra extrusora, sin restricción PP-B.
  const { availableExtruders, suggestedExtruder } = useMemo(() => {
    if (!selectedFormula || machines.length === 0) {
      return { availableExtruders: machines, suggestedExtruder: machines[0] || null };
    }

    const filtered = machines.filter((ext: any) => {
      const dynamicExtruderIds = machines.filter((machine: any) => machine.is_active !== false && machine.status === 'ACTIVE' && machine.is_dynamic_member).map((machine: any) => Number(machine.id));
      const machineOneId = machines.find((machine: any) => Number(machine.machine_number) === 1 || machine.code === 'EXT-01')?.id || 1;
      const clientAllowedExtruders = getClientAllowedExtruders(selectedFormula, dynamicExtruderIds, Number(machineOneId));
      if (clientAllowedExtruders) return clientAllowedExtruders.includes(Number(ext.id));

      // Matriz técnica solo para fórmulas fuera del catálogo de estos PDF.
      if (ext.has_formula_matrix) {
        const isMatched = ext.compatible_formulas.some((cf: any) => 
          cf.id === selectedFormula.id || cf.code === selectedFormula.code
        );
        if (!isMatched) return false;
      } else {
        // Conserva la compatibilidad histórica hasta que el cliente configure la matriz.
        if (selectedFormula.allowed_extruders && Array.isArray(selectedFormula.allowed_extruders) && selectedFormula.allowed_extruders.length > 0) {
        if (!selectedFormula.allowed_extruders.map(Number).includes(ext.id)) return false;
        }
        if (selectedFormula.restricted_extruders && Array.isArray(selectedFormula.restricted_extruders)) {
          if (selectedFormula.restricted_extruders.map(Number).includes(ext.id)) return false;
        }
      }

      return true;
    });

    // Sugerencia inteligente de máquina compatible
    const suggested = filtered.length > 0
      ? filtered.reduce((best: any, curr: any) => {
          const queueCurr = queueGroups.find((g: any) => Number(g.machine?.id) === Number(curr.id));
          const queueBest = queueGroups.find((g: any) => Number(g.machine?.id) === Number(best.id));
          const loadCurr = (queueCurr?.active?.length || 0) + (queueCurr?.waiting?.length || 0) + (queueCurr?.paused?.length || 0);
          const loadBest = (queueBest?.active?.length || 0) + (queueBest?.waiting?.length || 0) + (queueBest?.paused?.length || 0);
          return loadCurr < loadBest ? curr : best;
        }, filtered[0])
      : null;

    return {
      availableExtruders: filtered,
      suggestedExtruder: suggested || filtered[0] || null
    };
  }, [selectedFormula, machines, queueGroups]);

  // Actualizar extrusora seleccionada con la sugerencia al cambiar fórmula
  useEffect(() => {
    const autoAssignmentAllowed = !selectedFormula || isClientFormula(selectedFormula.code);
    if (selectedExtruderId === 'AUTO' && !autoAssignmentAllowed && suggestedExtruder) {
      setSelectedExtruderId(Number(suggestedExtruder.id));
    } else if (selectedExtruderId !== 'AUTO' && suggestedExtruder && (!selectedExtruderId || !availableExtruders.some((e: any) => Number(e.id) === Number(selectedExtruderId)))) {
      setSelectedExtruderId(suggestedExtruder.id);
    }
  }, [suggestedExtruder, availableExtruders, selectedExtruderId, selectedFormula?.code]);

  const selectedSilo = silos[0] || null;

  // El PP empacado en WIP tiene prioridad; el faltante se alimenta desde silos.
  const ppIngredients = useMemo(() => {
    return (formulaItems || []).filter((it: any) => isPpMaterial(it));
  }, [formulaItems]);
  const ppIngredient = ppIngredients[0] || null;
  const requiredKgPerBatch = (item: any) => Number(item?.required_quantity || 0);
  const ppRequiredKg = Number(ppIngredients.reduce((sum: number, item: any) => sum + requiredKgPerBatch(item), 0).toFixed(3));
  const ppEligibleMaterialIds = useMemo(() => new Set(ppIngredients.flatMap((item: any) =>
    (item.allowed_material_ids || [item.material_id]).map(Number)
  )), [ppIngredients]);
  const ppSiloStockKg = Number(silos.reduce((sum: number, silo: any) => sum + (Number(silo.current_stock_kg) || 0), 0).toFixed(3));
  const ppWipAvailableKg = Number(ppIngredients.reduce((sum: number, item: any) => sum + getPpWipCoverageKg(item), 0).toFixed(3));
  const ppPreviouslyConsumedSiloKg = Number(ppIngredients.reduce((sum: number, item: any) => sum + Number(item.previously_consumed_silo_kg || 0), 0).toFixed(3));
  const ppWarehousePackageAvailableKg = Number(ppIngredients.reduce((sum: number, item: any) => sum + getWarehousePackageAvailableKg(item), 0).toFixed(3));
  const ppScannedWipKg = Number(inputs.reduce((sum, input) =>
    ppEligibleMaterialIds.has(Number(input.material_id))
      ? sum + (Number(input.quantity) || 0)
      : sum, 0).toFixed(3));
  const ppRemainingDemandKg = Number(Math.max(0, ppRequiredKg - ppPreviouslyConsumedSiloKg).toFixed(3));
  const ppWipDoseRequiredKg = Math.min(ppRemainingDemandKg, ppWipAvailableKg);
  const ppMissingFromWipKg = Number(Math.max(0, ppRemainingDemandKg - ppWipAvailableKg).toFixed(3));
  const ppMustRequestFromWarehouse = ppMissingFromWipKg > 0.05 && ppWarehousePackageAvailableKg > 0.05;
  const ppSiloRequiredKg = Number(Math.max(0, ppRemainingDemandKg - ppWipDoseRequiredKg).toFixed(3));

  const nonPpIngredients = useMemo(() => {
    return (formulaItems || []).filter((it: any) => !isPpMaterial(it));
  }, [formulaItems]);

  const nonPpRequiredKg = useMemo(() => {
    return Number(nonPpIngredients.reduce((sum: number, it: any) => sum + requiredKgPerBatch(it), 0).toFixed(2));
  }, [nonPpIngredients]);

  // Las cantidades pertenecen al lote completo; elegir más QRs solo lo divide.
  const hasSufficientIngredients = nonPpIngredients.every((item: any) =>
    Number(item.available_wip_kg || 0) + 0.005 >= requiredKgPerBatch(item)
  );
  const hasFormulaIngredients = formulaItems.length > 0;
  const allWipAvailable = hasFormulaIngredients && hasSufficientIngredients && !ppMustRequestFromWarehouse;

  // Totales por origen para no mezclar el PP escaneado con los aditivos.
  const totalScannedNonPpKg = useMemo(() => {
    return inputs.reduce((sum, item) => ppEligibleMaterialIds.has(Number(item.material_id)) ? sum : sum + (Number(item.quantity) || 0), 0);
  }, [inputs, ppEligibleMaterialIds]);
  const totalScannedKg = Number((totalScannedNonPpKg + ppScannedWipKg).toFixed(3));

  // Verificación de stock en Silo para el PP de este lote
  const hasSufficientPpInSilo = useMemo(() => {
    return ppSiloRequiredKg <= 0.0005 || (silos.length === 2 && ppSiloStockKg + 0.0005 >= ppSiloRequiredKg);
  }, [ppSiloRequiredKg, ppSiloStockKg, silos.length]);

  // Validar cada aditivo por separado; un exceso en un material no debe
  // compensar el faltante de otro aunque el total de kg coincida.
  const isNonPpBalanced = nonPpIngredients.every((item: any) => {
    const allowedIds = new Set((item.allowed_material_ids || [item.material_id]).map(Number));
    const dosedForMaterial = inputs.reduce((sum, input) =>
      allowedIds.has(Number(input.material_id)) ? sum + (Number(input.quantity) || 0) : sum, 0);
    return Math.abs(dosedForMaterial - requiredKgPerBatch(item)) < 0.05;
  });

  const totalBatchKg = batchTargetKg;
  const weightPerContainerKg = Number((totalBatchKg / containerCount).toFixed(2));
  const ppWipBalanced = Math.abs(ppScannedWipKg - ppWipDoseRequiredKg) < 0.05;
  const isBatchBalanced = isNonPpBalanced && hasSufficientPpInSilo && ppWipBalanced && !ppMustRequestFromWarehouse;
  const progressPercent = Math.min(100, Math.round(((ppPreviouslyConsumedSiloKg + ppScannedWipKg + (hasSufficientPpInSilo ? ppSiloRequiredKg : 0) + totalScannedNonPpKg) / (totalBatchKg || 1)) * 100));

  // Conjunto de QRs ya dosificados en este batch
  const scannedQrCodesSet = useMemo(() => {
    return new Set(inputs.map(i => (i.qr_code || '').trim().toUpperCase()));
  }, [inputs]);

  // Helper para obtener la cola de sacos FIFO disponibles y el siguiente saco prioritario no agregado
  const getMaterialFifoState = (materialOrIngredient: any) => {
    const isObject = materialOrIngredient !== null && typeof materialOrIngredient === 'object';
    const requestedId = isObject ? Number(materialOrIngredient.material_id ?? materialOrIngredient.id) : Number(materialOrIngredient);
    const ingredientId = isObject
      ? Number(materialOrIngredient.ingredient_id ?? (materialOrIngredient.required_quantity !== undefined ? materialOrIngredient.id : 0))
      : 0;
    const item = (formulaItems || []).find((it: any) =>
      (ingredientId > 0 && Number(it.id) === ingredientId) ||
      Number(it.material_id) === requestedId ||
      (it.allowed_material_ids || []).map(Number).includes(requestedId)
    );
    if (!item) return { remainingFifoList: [], nextFifoSack: null, totalFifoAvailable: 0 };
    const allFifo = Array.isArray(item.fifo_qrs) ? item.fifo_qrs : [];
    const remainingFifoList = allFifo.filter((f: any) => !scannedQrCodesSet.has((f.qr_code || '').trim().toUpperCase()));
    const nextFifoSack = remainingFifoList[0] || null;
    const totalFifoAvailable = remainingFifoList.reduce((acc: number, f: any) => acc + (Number(f.amount) || 0), 0);
    return { remainingFifoList, nextFifoSack, totalFifoAvailable };
  };

  // Abrir escáner para un material específico o general (predeterminadamente abre la cámara)
  const handleOpenScanner = (mat?: {
    id: number;
    ingredient_id?: number;
    allowed_material_ids?: number[];
    name: string;
    required: number;
    suggested_fifo_qr?: string | null;
    suggested_fifo_amount?: number | null;
    fifo_qrs?: any[];
  }) => {
    if (mat) {
      const item = formulaItems.find((candidate: any) => Number(candidate.id) === Number(mat.ingredient_id || 0))
        || formulaItems.find((candidate: any) => Number(candidate.material_id) === Number(mat.id));
      const allowedIds = new Set((item?.allowed_material_ids || [mat.id]).map(Number));
      const alreadyDosed = inputs.reduce((sum, input) => allowedIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
      const pending = Math.max(0, Number((mat.required - alreadyDosed).toFixed(2)));
      const { remainingFifoList, nextFifoSack } = getMaterialFifoState(item || mat.id);

      setTargetMaterialForScan({
        id: mat.id,
        ingredient_id: item?.id,
        allowed_material_ids: item?.allowed_material_ids || [mat.id],
        name: mat.name,
        required: mat.required,
        pending,
        suggested_fifo_qr: nextFifoSack?.qr_code || mat.suggested_fifo_qr || null,
        suggested_fifo_amount: nextFifoSack ? Number(nextFifoSack.amount) : (mat.suggested_fifo_amount || null),
        fifo_qrs: remainingFifoList
      });
    } else {
      setTargetMaterialForScan(null);
    }
    setScannedQrInput('');
    setRecognizedChildQr(null);
    setCustomDoseQty('');
    setScanError(null);
    setIsScanModalOpen(true);
    setIsMixingCameraOpen(true);
  };

  // Sincronizar targetMaterialForScan con la última información de FIFO cuando se refrescan los detalles o cambian los inputs
  useEffect(() => {
    if (targetMaterialForScan && formulaDetails?.items) {
      const updatedItem = formulaDetails.items.find((it: any) =>
        Number(it.id) === Number(targetMaterialForScan.ingredient_id || 0) ||
        Number(it.material_id) === Number(targetMaterialForScan.id)
      );
      if (updatedItem) {
        const { remainingFifoList, nextFifoSack } = getMaterialFifoState(updatedItem);
        const allowedIds = new Set((updatedItem.allowed_material_ids || [updatedItem.material_id]).map(Number));
        const alreadyDosed = inputs.reduce((sum, input) => allowedIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
        const pending = Math.max(0, Number((targetMaterialForScan.required - alreadyDosed).toFixed(2)));

        setTargetMaterialForScan(prev => prev ? ({
          ...prev,
          pending,
          suggested_fifo_qr: nextFifoSack?.qr_code || null,
          suggested_fifo_amount: nextFifoSack ? Number(nextFifoSack.amount) : null,
          fifo_qrs: remainingFifoList
        }) : null);
      }
    }
  }, [formulaDetails, inputs, targetMaterialForScan?.id, targetMaterialForScan?.ingredient_id]);

  // Abrir modal de Orden de Consumo (ODC) hacia Almacén con insumos precargados y editables
  const handleOpenOdcModal = (mode: 'missing' | 'full' | 'single', singleItem?: any) => {
    if (!selectedFormula && !singleItem) {
      toast.warning('Selecciona una fórmula primero para cargar los materiales.');
      return;
    }

    if (mode === 'single' && singleItem) {
      const req = isPpMaterial(singleItem) ? getRemainingPpDemandKg(singleItem) : requiredKgPerBatch(singleItem);
      const wip = isPpMaterial(singleItem)
        ? getPpWipCoverageKg(singleItem)
        : Math.max(0, Number(singleItem.physical_wip_kg ?? singleItem.available_wip_kg ?? 0));
      const missing = Math.max(0, Number((req - wip).toFixed(2)));
      const requestable = isPpMaterial(singleItem) ? Math.min(missing, getWarehousePackageAvailableKg(singleItem)) : missing;
      if (requestable <= 0.005) {
        const unscannable = Number(singleItem.unscannable_wip_kg || 0);
        toast.info(unscannable > 0.005
          ? `${singleItem.material_name}: hay ${unscannable.toFixed(2)} kg en WIP sin un QR hijo activo. No se creó una ODC duplicada; solicita corregir el QR/WIP existente.`
          : isPpMaterial(singleItem) && missing > 0.005
            ? `No hay costales completos disponibles de ${singleItem.material_name} en Almacén. El faltante de ${missing.toFixed(2)} kg podrá cubrirse desde los silos.`
            : `${singleItem.material_name} ya tiene cobertura suficiente en WIP para esta mezcla.`);
        return;
      }

      const preloaded: PreloadedOdcItem[] = [{
        material_id: singleItem.material_id,
        eligible_material_ids: singleItem.allowed_material_ids || [singleItem.material_id],
        eligible_materials: singleItem.eligible_materials || [],
        equivalence_tag_id: singleItem.equivalence_tag_id || null,
        equivalence_tag_name: singleItem.equivalenceTag?.name || null,
        req_quantity: requestable,
        material: {
          id: singleItem.material_id,
          name: singleItem.material_name,
          material_code: singleItem.material_code,
          description: isPpMaterial(singleItem)
            ? `PP prioritario desde Almacén. Faltan ${missing.toFixed(2)} kg en WIP; solicita hasta ${requestable.toFixed(2)} kg por ODC respetando FIFO y las presentaciones registradas. El silo cubre solo el saldo posterior.`
            : `Faltan ${missing.toFixed(2)} kg en WIP Extrusión (Receta requiere ${req.toFixed(2)} kg)`
        },
        unit: { code: 'KG' },
        isConfirmed: false
      }];

      const notesStr = `Solicitud de insumo individual para Extrusión - Fórmula: ${selectedFormula?.name || ''} ${selectedFormula?.code ? `(${selectedFormula.code})` : ''}. Material: ${singleItem.material_name}. Faltante en piso: ${missing.toFixed(2)} kg.${isPpMaterial(singleItem) ? ' El inventario de PP disponible en Almacén tiene prioridad por ODC; los silos solo cubrirán el saldo posterior.' : ''}`;

      setOdcInitialItems(preloaded);
      setOdcInitialNotes(notesStr);
      setIsOdcModalOpen(true);
      return;
    }

    if (mode === 'full' && allWipAvailable) {
      toast.info('La fórmula ya cuenta con insumos suficientes en piso (WIP) para preparar la mezcla.');
      return;
    }

    let preloaded: PreloadedOdcItem[] = [];
    let notesStr = '';

    if (mode === 'full') {
      // Solicita los insumos de fórmula; PP solo se pide en costales si hay paquetes disponibles.
      const itemsToLoad = formulaItems.filter((item: any) =>
        !isPpMaterial(item) || (getPpWipCoverageKg(item) + 0.005 < requiredKgPerBatch(item) && getWarehousePackageAvailableKg(item) > 0.005)
      );

      preloaded = itemsToLoad.map((item: any) => {
        const req = isPpMaterial(item) ? getRemainingPpDemandKg(item) : requiredKgPerBatch(item);
        const wip = isPpMaterial(item) ? getPpWipCoverageKg(item) : Math.max(0, Number(item.physical_wip_kg ?? item.available_wip_kg ?? 0));
        const missing = isPpMaterial(item) ? Math.max(0, req - wip) : req;
        const requestable = isPpMaterial(item) ? Math.min(missing, getWarehousePackageAvailableKg(item)) : req;
        return {
          material_id: item.material_id,
          eligible_material_ids: item.allowed_material_ids || [item.material_id],
          eligible_materials: item.eligible_materials || [],
          equivalence_tag_id: item.equivalence_tag_id || null,
          equivalence_tag_name: item.equivalenceTag?.name || null,
          req_quantity: requestable,
          material: {
            id: item.material_id,
            name: item.material_name,
            material_code: item.material_code,
            description: isPpMaterial(item)
              ? `PP de Almacén primero: faltan ${missing.toFixed(2)} kg en WIP; ODC hasta ${requestable.toFixed(2)} kg respetando FIFO y las presentaciones registradas. El saldo se alimenta desde silo.`
              : `Receta: ${selectedFormula?.name || ''} - Requerido: ${req.toFixed(2)} kg`
          },
          unit: { code: 'KG' },
          isConfirmed: false
        };
      });

      preloaded = preloaded.filter((item) => Number(item.req_quantity) > 0.005);
      if (preloaded.length === 0) {
        toast.info('No hay materiales que solicitar. El PP de esta mezcla puede cubrirse desde los silos.');
        return;
      }

      notesStr = `Solicitud de materiales para Mezcladora - Fórmula: ${selectedFormula?.name || ''} ${selectedFormula?.code ? `(${selectedFormula.code})` : ''}. El PP disponible en Almacén se surte primero a WIP por ODC, respetando FIFO y presentaciones; el faltante posterior se cubre desde silos.`;
    } else {
      // El WIP cubre la fórmula con stock existente; solicitar solo el déficit
      // respecto al tamaño total de mezcla (incluye varias tandas/contendedores).
      const candidateItems = formulaItems.map((item: any) => {
          const req = isPpMaterial(item) ? getRemainingPpDemandKg(item) : requiredKgPerBatch(item);
          const wip = isPpMaterial(item) ? getPpWipCoverageKg(item) : Math.max(0, Number(item.physical_wip_kg ?? item.available_wip_kg ?? 0));
          const missing = Math.max(0, Number((req - wip).toFixed(2)));
          const requestable = isPpMaterial(item) ? Math.min(missing, getWarehousePackageAvailableKg(item)) : missing;
          return { item, req, wip, missing, requestable };
        })
        .filter(({ requestable }) => requestable > 0.005);

      if (candidateItems.length === 0) {
        const unscannableKg = formulaItems.reduce((sum: number, item: any) =>
          sum + (isPpMaterial(item) ? 0 : Number(item.unscannable_wip_kg || 0)), 0);
        toast.info(unscannableKg > 0.005
          ? `El stock físico cubre la receta, pero ${unscannableKg.toFixed(2)} kg no tienen un QR hijo activo. No se creó una ODC duplicada; hay que corregir el QR/WIP existente.`
          : 'No hay inventario de PP surtible mediante ODC ni otros faltantes en WIP; los silos pueden cubrir el PP restante.');
        return;
      }

      preloaded = candidateItems.map(({ item, req, wip, missing, requestable }: any) => {
        return {
          material_id: item.material_id,
          eligible_material_ids: item.allowed_material_ids || [item.material_id],
          eligible_materials: item.eligible_materials || [],
          equivalence_tag_id: item.equivalence_tag_id || null,
          equivalence_tag_name: item.equivalenceTag?.name || null,
          req_quantity: requestable,
          material: {
            id: item.material_id,
            name: item.material_name,
            material_code: item.material_code,
            description: isPpMaterial(item)
              ? `PP prioritario desde Almacén. Receta: ${req.toFixed(2)} kg; WIP: ${wip.toFixed(2)} kg; faltante: ${missing.toFixed(2)} kg; se solicitan hasta ${requestable.toFixed(2)} kg por ODC respetando FIFO y presentaciones; silo cubre el resto.`
              : `Requerido para esta mezcla: ${req.toFixed(2)} kg. WIP disponible: ${wip.toFixed(2)} kg. Faltante a solicitar: ${missing.toFixed(2)} kg.`
          },
          unit: { code: 'KG' },
          isConfirmed: false
        };
      });

      notesStr = `Solicitud de materiales faltantes para Mezcladora - Fórmula: ${selectedFormula?.name || ''} ${selectedFormula?.code ? `(${selectedFormula.code})` : ''}. El PP disponible en Almacén se solicita por ODC y se consume antes del silo; el silo cubre solo el faltante posterior.`;
    }

    toast.info('ODC preparada con faltantes de fórmula; el PP de Almacén tiene prioridad y el silo cubrirá solo el saldo posterior.');

    setOdcInitialItems(preloaded);
    setOdcInitialNotes(notesStr);
    setIsOdcModalOpen(true);
  };

  // Validar código QR escaneado (estricto QR Hijo -SN)
  const handleValidateChildQr = async (qrToValidate?: string) => {
    const scannedValue = (qrToValidate || scannedQrInput).trim();
    // Preserve the case-sensitive Base64 payload of encrypted system QR labels.
    const isEncryptedQr = /^AGY:/i.test(scannedValue);
    const cleanQr = isEncryptedQr ? `AGY:${scannedValue.slice(4)}` : scannedValue.toUpperCase();
    setScanError(null);

    if (!cleanQr) {
      setScanError('Por favor introduce o escanea un código QR.');
      return;
    }

    // 2. REGLA ESTRICTA: Solo reconocer QR Hijos (-SN) para preparación de mezclas
    if (!isEncryptedQr && !cleanQr.includes('-SN')) {
      const err = 'Código rechazado: Solo se admiten QRs Hijos (-SN) surtidos hacia el WIP de Extrusión. (Los QRs Padre o Lotes de almacén deben surtirse primero).';
      setScanError(err);
      toast.error(err);
      return;
    }

    setIsValidatingQr(true);
    try {
      const childData = await fetchWipChildQr(cleanQr, pausedPreparationId);

      // Bloquear escaneo de Polipropileno (PP)
      // Calcular cantidad sugerida inteligentemente y verificar pertenencia a receta
      const formulaItems = formulaDetails?.items || [];
      const matchingItem = formulaItems.find((it: any) =>
        (it.allowed_material_ids || [it.material_id]).map(Number).includes(Number(childData.material_id))
      );

      if (!matchingItem) {
        const err = `El material escaneado "${childData.material_name}" (${childData.material_code || 'S/C'}) no forma parte de la receta de esta fórmula.`;
        setScanError(err);
        toast.error(err);
        setRecognizedChildQr(null);
        return;
      }

      // El backend entrega la lista FIFO disponible. Guiamos cada escaneo al
      // siguiente QR de esa lista para consumir primero el WIP más antiguo y
      // después los insumos recibidos recientemente por ODC.
      const { nextFifoSack } = getMaterialFifoState(matchingItem);
      const expectedFifoQr = nextFifoSack?.qr_code;
      if (expectedFifoQr && childData.qr_code.trim().toUpperCase() !== expectedFifoQr.trim().toUpperCase()) {
        const expectedOrigin = nextFifoSack.source_type === 'ODC'
          ? `material surtido por ODC${nextFifoSack.source_order_number ? ` ${nextFifoSack.source_order_number}` : ''}`
          : 'material que ya estaba en el WIP';
        const err = `Sigue el orden FIFO: escanea primero ${expectedOrigin} (${expectedFifoQr}).`;
        setScanError(err);
        toast.error(err);
        setRecognizedChildQr(null);
        return;
      }

      if (targetMaterialForScan && Number(matchingItem.id) !== Number(targetMaterialForScan.ingredient_id || 0)) {
        toast.info(`Insumo detectado: "${childData.material_name}". Se sincronizó la dosificación a este insumo de la receta.`);
        const allowedIds = new Set((matchingItem.allowed_material_ids || [matchingItem.material_id]).map(Number));
        const alreadyDosed = inputs.reduce((sum, input) => allowedIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
        const pending = Math.max(0, requiredKgPerBatch(matchingItem) - alreadyDosed);
        setTargetMaterialForScan({
          id: matchingItem.material_id,
          ingredient_id: matchingItem.id,
          allowed_material_ids: matchingItem.allowed_material_ids || [matchingItem.material_id],
          name: matchingItem.material_name,
          required: requiredKgPerBatch(matchingItem),
          pending
        });
      }

      setRecognizedChildQr(childData);

      let suggestedQty = Number(childData.available_amount);
      if (matchingItem) {
        const allowedIds = new Set((matchingItem.allowed_material_ids || [matchingItem.material_id]).map(Number));
        const alreadyDosed = inputs.reduce((sum, input) => allowedIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
        const pending = Math.max(0, requiredKgPerBatch(matchingItem) - alreadyDosed);
        if (pending > 0 && pending < suggestedQty) {
          suggestedQty = Number(pending.toFixed(2));
        }
      }

      // Prellenar cantidad con opción a modificar
      setCustomDoseQty(suggestedQty);
      toast.success(`QR Hijo reconocido: ${childData.material_name} (${childData.available_amount} kg en WIP)`);
    } catch (err: any) {
      const msg = err.response?.data?.message || err.response?.data?.errors?.[0] || err.message || 'Error al validar QR Hijo.';
      setScanError(msg);
      toast.error(msg);
      setRecognizedChildQr(null);
      refetchFormulaDetails();
    } finally {
      setIsValidatingQr(false);
    }
  };

  // Confirmar y agregar insumo escaneado al batch
  const handleConfirmDose = () => {
    if (!recognizedChildQr) {
      toast.error('Primero debes validar un QR Hijo válido.');
      return;
    }

    const qty = Number(customDoseQty);
    if (isNaN(qty) || qty <= 0) {
      toast.error('La cantidad a dosificar debe ser mayor a 0 kg.');
      return;
    }

    // Un QR puede aportar en más de una dosificación del mismo borrador.
    // Se acumula en una sola línea y se valida contra el saldo total del saco.
    const existingIndex = inputs.findIndex(i => (i.qr_code || '').trim().toUpperCase() === recognizedChildQr.qr_code.trim().toUpperCase());
    const previousQrQuantity = existingIndex >= 0 ? Number(inputs[existingIndex].quantity) || 0 : 0;
    const combinedQrQuantity = Number((previousQrQuantity + qty).toFixed(3));
    const alreadyConsumedForQr = consumedQrCodes.has(recognizedChildQr.qr_code.trim().toUpperCase()) ? previousQrQuantity : 0;
    const totalAllowanceForQr = Number(recognizedChildQr.available_amount) + alreadyConsumedForQr;
    if (combinedQrQuantity > totalAllowanceForQr + 0.005) {
      const remainingOnQr = Math.max(0, Number((totalAllowanceForQr - previousQrQuantity).toFixed(2)));
      toast.error(`Este QR ya aporta ${previousQrQuantity.toFixed(2)} kg. Solo puedes agregar ${remainingOnQr.toFixed(2)} kg más (disponible total: ${Number(recognizedChildQr.available_amount).toFixed(2)} kg).`);
      return;
    }

    const formulaItemForDose = (formulaDetails?.items || []).find((item: any) =>
      (item.allowed_material_ids || [item.material_id]).map(Number).includes(Number(recognizedChildQr.material_id))
    );
    if (formulaItemForDose) {
      const allowedDoseIds = new Set((formulaItemForDose.allowed_material_ids || [formulaItemForDose.material_id]).map(Number));
      const alreadyDosed = inputs.reduce((sum, input) => allowedDoseIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
      if (alreadyDosed + qty > requiredKgPerBatch(formulaItemForDose) + 0.005) {
        toast.error(`La receta requiere ${requiredKgPerBatch(formulaItemForDose).toFixed(2)} kg de ${formulaItemForDose.material_name}; esta captura excede la dosis pendiente.`);
        return;
      }
    }

    const updatedInput = {
      qr_code: recognizedChildQr.qr_code,
      quantity: combinedQrQuantity,
      material_id: recognizedChildQr.material_id,
      material_name: recognizedChildQr.material_name,
      material_code: recognizedChildQr.material_code
    };
    const newInputs = existingIndex >= 0
      ? inputs.map((input, index) => index === existingIndex ? updatedInput : input)
      : [...inputs, updatedInput];
    setInputs(newInputs);

    // Calcular estado restante del insumo dosificado
    const matId = recognizedChildQr.material_id;
    const formulaItem = (formulaItems || []).find((it: any) =>
      (it.allowed_material_ids || [it.material_id]).map(Number).includes(Number(matId))
    );
    const targetReq = Number(targetMaterialForScan?.required || requiredKgPerBatch(formulaItem));
    const allowedIds = new Set((formulaItem?.allowed_material_ids || [matId]).map(Number));
    const newAlreadyDosed = newInputs.reduce((sum, input) => allowedIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
    const newPending = Math.max(0, Number((targetReq - newAlreadyDosed).toFixed(2)));

    // Obtener los siguientes sacos FIFO disponibles que no estén en newInputs
    const allFifo = Array.isArray(formulaItem?.fifo_qrs) ? formulaItem.fifo_qrs : [];
    const remainingFifo = allFifo.filter((f: any) => 
      !newInputs.some(inp => inp.qr_code.toUpperCase() === (f.qr_code || '').trim().toUpperCase())
    );
    const nextFifo = remainingFifo[0] || null;

    if (newPending > 0.05 && targetMaterialForScan) {
      // Aún falta material para completar la receta: mantener modal abierto y señalar el siguiente FIFO
      toast.info(`Dosificados ${qty} kg de ${recognizedChildQr.material_name}. Faltan ${newPending.toFixed(2)} kg. Señalando siguiente saco FIFO.`);
      
      setTargetMaterialForScan({
        ...targetMaterialForScan,
        pending: newPending,
        suggested_fifo_qr: nextFifo?.qr_code || null,
        suggested_fifo_amount: nextFifo ? Number(nextFifo.amount) : null,
        fifo_qrs: remainingFifo
      });
      setScannedQrInput('');
      setRecognizedChildQr(null);
      setCustomDoseQty('');
      setScanError(null);
    } else {
      // Insumo completado
      toast.success(`¡Insumo ${recognizedChildQr.material_name} completado al 100%! (${targetReq.toFixed(2)} kg dosificados).`);
      setIsScanModalOpen(false);
      setScannedQrInput('');
      setRecognizedChildQr(null);
      setCustomDoseQty('');
      setScanError(null);
      setTargetMaterialForScan(null);
    }
  };

  const removeInput = (index: number) => {
    if (consumedQrCodes.has((inputs[index]?.qr_code || '').trim().toUpperCase())) {
      toast.error('Este insumo ya fue confirmado como utilizado; no se puede retirar del borrador.');
      return;
    }
    setInputs(prev => prev.filter((_, i) => i !== index));
  };

  const resumeMixDraft = (draft: any) => {
    const snapshot = draft.metadata?.mix_draft;
    if (!snapshot) return toast.error('El borrador no contiene una configuración válida.');
    setPausedPreparationId(Number(draft.id));
    setFormulaId(String(snapshot.formula_id || draft.formula_id));
    setSelectedColor(snapshot.output_color || '');
    setContainerCount(Number(snapshot.container_count || 1));
    setContainerQrCodes(Array.from({ length: Number(snapshot.container_count || 1) }, () => ''));
    setSelectedExtruderId(snapshot.extruder_id ? Number(snapshot.extruder_id) : 'AUTO');
    setNotes(snapshot.notes || '');
    setInputs(Array.isArray(snapshot.inputs) ? snapshot.inputs : []);
    setConsumedQrCodes(new Set((draft.consumed_inputs || []).map((row: any) => String(row.qr_code || '').trim().toUpperCase()).filter(Boolean)));
    setMixingStep(2);
    toast.success(`Se reanudó ${draft.folio}. Los insumos ya confirmados aparecen protegidos contra doble consumo.`);
  };

  const pauseMixDraft = async (confirmInputsConsumed: boolean) => {
    if (pauseRequestInFlight.current) return;
    if (!formulaId) return toast.error('Selecciona una fórmula antes de guardar la pausa.');
    if (confirmInputsConsumed && !window.confirm('¿Confirmas que todos los aditivos agregados a la lista ya se dosificaron físicamente? Se descontarán ahora del WIP y no se podrán retirar del borrador. El PP de silos se consumirá al registrar la mezcla final.')) return;
    pauseRequestInFlight.current = true;
    try {
      const response: any = await apiClient.post('/extrusion/mix-drafts', {
        preparation_id: pausedPreparationId || undefined,
        formula_id: Number(formulaId),
        output_color: selectedColor || undefined,
        container_count: containerCount,
        extruder_id: selectedExtruderId === 'AUTO' ? undefined : Number(selectedExtruderId),
        inputs: inputs.map((item) => ({ qr_code: item.qr_code, quantity: Number(item.quantity) })),
        notes: notes.trim() || undefined,
        confirm_inputs_consumed: confirmInputsConsumed,
      });
      const draft = response?.data?.data ?? response?.data;
      await Promise.all([
        refetchPausedDrafts(),
        queryClient.invalidateQueries({ queryKey: ['extrusion', 'formula-details'] }),
        queryClient.invalidateQueries({ queryKey: ['extrusion', 'wip-inventory'] }),
        queryClient.invalidateQueries({ queryKey: ['warehouse', 'inventory'] }),
      ]);
      toast.success(`Preparación ${draft?.folio || ''} pausada y guardada.`);
      onCancel?.();
    } catch (error: any) {
      toast.error(error?.response?.data?.message || 'No se pudo guardar la preparación pausada.');
    } finally {
      pauseRequestInFlight.current = false;
    }
  };

  const discardMixDraft = async (draft: any) => {
    if (!window.confirm(`¿Descartar ${draft.folio} y empezar de nuevo? Solo se puede si ningún insumo fue confirmado como consumido.`)) return;
    try {
      await apiClient.delete(`/extrusion/mix-drafts/${draft.id}`);
      await refetchPausedDrafts();
      toast.success('Borrador descartado; puedes empezar una preparación nueva.');
    } catch (error: any) {
      toast.error(error?.response?.data?.message || 'No se pudo descartar. Si ya se descontó material, debes continuar la preparación.');
    }
  };

  const validateAndSelectContainerQr = async (scannedQr: string, containerIndex: number) => {
    setIsValidatingContainerQr(true);
    try {
      const response: any = await apiClient.post('/extrusion/mix/container-qr/validate', { qr_code: scannedQr });
      const result = response?.data?.data || response?.data || response;
      const canonicalQrCode = String(result?.qr_code || '').trim();
      if (!result?.available || !canonicalQrCode) throw new Error('El servidor no confirmó que el QR esté disponible.');

      if (containerQrCodes.some((value, index) => index !== containerIndex
        && value.trim().toUpperCase() === canonicalQrCode.toUpperCase())) {
        toast.error('Ese QR ya está seleccionado en otro contenedor de esta preparación.');
        return;
      }
      setContainerQrCodes((current) => {
        const updated = [...current];
        updated[containerIndex] = canonicalQrCode;
        return updated;
      });
      toast.success(`QR ${canonicalQrCode} válido y disponible. Se asignará al registrar la mezcla.`);
    } catch (error: any) {
      toast.error(error?.friendlyMessage || error?.response?.data?.message || error?.message || 'No se pudo validar el QR.');
    } finally {
      setIsValidatingContainerQr(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mixingStep !== 2) return;
    if (!hasLinkedActivePti) {
      toast.error('Registra y enlaza un PTI activo a esta fórmula antes de preparar la mezcla.');
      return;
    }
    if (!formulaId) {
      toast.error('Selecciona una fórmula de extrusión.');
      return;
    }
    if (containerQrCodes.length !== containerCount || containerQrCodes.some((code) => !String(code || '').trim())) {
      toast.error(`Escanea un QR virgen distinto para cada uno de los ${containerCount} contenedores.`);
      return;
    }
    if (formulaColorOptions.length > 0 && !selectedColor) {
      toast.error('Selecciona el color de producción para cargar su receta y masterbatch correctos.');
      return;
    }
    if (selectedFormula && getFormulaColorLabel(selectedFormula) !== selectedColor) {
      toast.error('El color seleccionado no corresponde a la fórmula elegida.');
      return;
    }
    if (availableExtruders.length === 0) {
      toast.error('No hay una extrusora compatible activa para esta fórmula.');
      return;
    }
    if (ppSiloRequiredKg > 0.0005 && !hasSufficientPpInSilo) {
      toast.error(`Stock insuficiente o configuración incompleta de silos: faltan ${ppSiloRequiredKg.toFixed(2)} kg de PP después de WIP; hay ${ppSiloStockKg} kg disponibles.`);
      return;
    }
    if (nonPpRequiredKg > 0 && inputs.length === 0) {
      toast.error('Debes agregar al menos un insumo de aditivos escaneado con QR Hijo desde WIP.');
      return;
    }

    // Revalidate selected labels before asking for Admin approval. This catches
    // stale/unregistered QRs without consuming the one-time approval token.
    setIsValidatingContainerQr(true);
    try {
      for (const qrCode of containerQrCodes) {
        const response: any = await apiClient.post('/extrusion/mix/container-qr/validate', { qr_code: qrCode });
        const result = response?.data?.data || response?.data || response;
        if (!result?.available) throw new Error(`El QR ${qrCode} no está disponible.`);
      }
    } catch (error: any) {
      toast.error(error?.friendlyMessage || error?.response?.data?.message || error?.message || 'No se pudieron validar los QR de contenedor.');
      return;
    } finally {
      setIsValidatingContainerQr(false);
    }

    const mixPayload = {
      formula_id: formulaId,
      output_color: getFormulaColorLabel(selectedFormula) || undefined,
      // El backend distribuye el consumo entre ambos silos por stock disponible.
      silo_inputs: [],
      preparation_id: pausedPreparationId || ticket?.id,
      container_count: containerCount,
      container_qr_codes: containerQrCodes,
      extruder_id: selectedExtruderId === 'AUTO' ? undefined : Number(selectedExtruderId),
      inputs: inputs.map(i => ({ qr_code: i.qr_code, quantity: Number(i.quantity), material_id: Number(i.material_id) })),
      notes: notes.trim() || undefined
    };

    if (import.meta.env.DEV) {
      setPendingMixPayload(mixPayload);
      setApprovalIdentifier('');
      setApprovalPassword('');
      setApprovalError('');
      setIsAdminApprovalOpen(true);
      return;
    }

    submitMix(mixPayload, undefined);
  };

  const submitMix = (mixPayload: any, approvalToken?: string) => mutation.mutate({ payload: mixPayload, approvalToken }, {
      onSuccess: (res: any) => {
        const data = res?.data || res;
        const createdContainers = data.containers || [];
        const assignedExtruderId = Number(data.extruder_id || (selectedExtruderId === 'AUTO' ? 0 : selectedExtruderId)) || null;
        const assignedExtruderName = machines.find((machine: any) => Number(machine.id) === assignedExtruderId)?.name || (assignedExtruderId ? `Extrusora ${assignedExtruderId}` : 'sin asignación');

        toast.success(`¡Mezcla registrada y encolada con éxito en ${assignedExtruderName}!`);
        sendBrowserNotification(`Mezcla Registrada: ${assignedExtruderName}`, {
          body: `Folio: ${data.folio || 'MIX-EXT'} | Fórmula: ${selectedFormula?.name || ''} | ${createdContainers.length || containerCount} contenedor(es) listos.`,
          icon: '/favicon.ico'
        });

        // Preparar y desplegar modal con las N etiquetas QR listas para imprimir
        setMixResultModalData({
          folio: data.folio || `MIX-EXT-${Date.now()}`,
          formula_name: selectedFormula?.name || 'Fórmula Extrusión',
          formula_code: selectedFormula?.code || '',
          total_quantity: Number(data.total_quantity || totalBatchKg),
          extruder_id: assignedExtruderId,
          containers: createdContainers.length > 0 ? createdContainers : containerQrCodes.map((qrCode, index) => ({
            container_number: index + 1,
            total_containers: containerCount,
            qr_code: qrCode,
            capacity_kg: index === containerCount - 1
              ? Number((Number(data.total_quantity || totalBatchKg) - weightPerContainerKg * (containerCount - 1)).toFixed(2))
              : weightPerContainerKg,
            formula_name: selectedFormula?.name || '',
            formula_code: selectedFormula?.code || '',
            folio: data.folio || '',
            extruder_id: assignedExtruderId
          }))
        });
        setIsPrintModalOpen(true);

        // Limpiar formulario operativo
        setInputs([]);
        setPausedPreparationId(null);
        setConsumedQrCodes(new Set());
        setNotes('');
        setContainerCount(1);
        setContainerQrCodes(['']);
        // NOTA: No llamamos onSuccess() aquí porque desmontaría MixingTerminalForm
        // y destruiría el modal de impresión. onSuccess() se llama al cerrar el modal o finalizar.
      },
      onError: (err: any) => {
        const msg = err.friendlyMessage || err.response?.data?.error?.message || err.response?.data?.message || err.message || 'Error al registrar la mezcla.';
        toast.error(msg);
      }
    });

  const confirmAdminApproval = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pendingMixPayload || isApprovingMix) return;
    setIsApprovingMix(true);
    setApprovalError('');
    try {
      const response: any = await apiClient.post('/auth/authorize-extrusion-mix', {
        identifier: approvalIdentifier.trim(),
        password: approvalPassword,
      });
      const result = response?.data || response;
      const token = result?.token;
      if (!token) throw new Error('El servidor no emitió una autorización temporal válida.');
      const authorizedPayload = pendingMixPayload;
      setPendingMixPayload(null);
      setApprovalPassword('');
      setIsAdminApprovalOpen(false);
      toast.success(`Autorizado por ${result?.approver?.name || result?.approver?.role || 'Administración'}.`);
      submitMix(authorizedPayload, token);
    } catch (error: any) {
      setApprovalError(error?.response?.data?.message || error?.message || 'No se pudo confirmar la autorización.');
    } finally {
      setIsApprovingMix(false);
    }
  };

  return (
    <div className="space-y-5">
      {pausedDrafts.length > 0 && !pausedPreparationId && (
        <section aria-label="Preparaciones pausadas" className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-bold text-foreground">Preparaciones pausadas</h3>
              <p className="text-sm text-muted-foreground">Retoma el avance guardado para continuar con la misma mezcla.</p>
            </div>
            <Badge variant="warning">{pausedDrafts.length} pendiente{pausedDrafts.length === 1 ? '' : 's'}</Badge>
          </div>
          <div className="grid gap-2">
            {pausedDrafts.map((draft: any) => (
              <article key={draft.id} className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="break-words font-bold text-foreground">{draft.folio} · {draft.formula_name}</p>
                  <p className="text-sm text-muted-foreground">{draft.metadata?.mix_draft?.inputs?.length || 0} insumo(s) capturados · {Number((draft.consumed_inputs || []).reduce((sum: number, row: any) => sum + Number(row.quantity || 0), 0)).toFixed(2)} kg consumidos · {Number(draft.reserved_quantity || 0).toFixed(2)} kg reservados</p>
                </div>
                <div className="flex flex-col gap-2 sm:flex-row">
                  {(draft.consumed_inputs || []).length === 0 && <Button type="button" variant="outline" onClick={() => discardMixDraft(draft)} className="min-h-12 gap-2 font-bold"><Icon name="restart_alt" size={18} /> Reiniciar</Button>}
                  <Button type="button" onClick={() => resumeMixDraft(draft)} className="min-h-12 w-full shrink-0 gap-2 font-bold sm:w-auto"><Icon name="play_arrow" size={18} /> Continuar preparación</Button>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}
      <form onSubmit={handleSubmit} className="space-y-5">
      <nav aria-label="Pasos para preparar una mezcla" className="rounded-xl border border-border bg-card px-4 py-3 sm:px-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-sm font-bold text-foreground">Paso {mixingStep} de 2</p>
          <p className="text-sm text-muted-foreground">{mixingStep === 1 ? 'Configura el lote' : 'Revisa los insumos'}</p>
        </div>
        <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Avance de preparación" aria-valuemin={1} aria-valuemax={2} aria-valuenow={mixingStep}>
          <div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: mixingStep === 1 ? '50%' : '100%' }} />
        </div>
        <div className="grid grid-cols-2 gap-3">
        <button
          type="button"
          onClick={() => setMixingStep(1)}
          aria-current={mixingStep === 1 ? 'step' : undefined}
          className={`flex min-h-12 min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:gap-3 sm:px-3 ${mixingStep === 1 ? 'text-foreground' : 'text-emerald-700 dark:text-emerald-300 hover:bg-muted/50'}`}
        >
          <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base font-black ${mixingStep === 1 ? 'bg-primary text-primary-foreground' : 'bg-emerald-700 text-white dark:bg-emerald-600'}`}>{mixingStep === 1 ? '1' : '✓'}</span>
          <span className="min-w-0">
            <span className="block text-sm font-bold sm:text-base">Configurar lote</span>
            <span className="hidden text-sm text-muted-foreground sm:block">Fórmula, destino y contenedores</span>
          </span>
        </button>
        <div
          aria-current={mixingStep === 2 ? 'step' : undefined}
          className={`flex min-h-12 min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 sm:gap-3 sm:px-3 ${mixingStep === 2 ? 'text-foreground' : 'text-muted-foreground'}`}
        >
          <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base font-black ${mixingStep === 2 ? 'bg-primary text-primary-foreground' : 'border border-border bg-muted text-muted-foreground'}`}>2</span>
          <span className="min-w-0">
            <span className="block text-sm font-bold sm:text-base">Registrar insumos</span>
            <span className="hidden text-sm text-muted-foreground sm:block">Escanea y registra los materiales</span>
          </span>
        </div>
        </div>
      </nav>

      {/* Grid de 2 Columnas: Receta & Contenedor Destino vs Surtido de Materiales */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Columna Izquierda: Selección de Receta y Contenedor Destino */}
        <div className={`${mixingStep === 1 ? 'lg:col-span-12' : 'hidden'} space-y-4`}>
          {mixingStep === 1 ? (
          <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden flex flex-col">
            {/* Header del Card de Configuración */}
            <div className="px-4 py-3 bg-muted/40 border-b border-border flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center font-bold shrink-0">
                  <Icon name="science" size={18} />
                </div>
                <div className="min-w-0">
                  <h3 className="font-black text-base leading-tight text-foreground">
                    Datos del lote
                  </h3>
                  <p className="text-sm text-muted-foreground font-medium">
                    Fórmula, destino y envases
                  </p>
                </div>
              </div>
              <div className="shrink-0">
                {ticket ? (
                  <Badge variant="warning" className="font-mono text-xs font-bold px-2 py-0.5">
                    {ticket.folio}
                  </Badge>
                ) : (
                  <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded bg-muted text-muted-foreground border border-border">
                    Lote Estándar
                  </span>
                )}
              </div>
            </div>

            <div className="p-4 space-y-4">
              {/* 1. Seleccionar fórmula y después confirmar su color de salida */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-base font-bold text-foreground flex items-center gap-2">
                    <Icon name="menu_book" size={14} className="text-primary" />
                    <span>Fórmula *</span>
                  </label>
                  {selectedFormula?.code && (
                    <span className="font-mono text-[10px] font-black text-primary bg-primary/10 px-2 py-0.5 rounded border border-primary/20 shrink-0">
                      {selectedFormula.code}
                    </span>
                  )}
                </div>

                <div className="relative">
                  <select
                    required
                    value={formulaId}
                    onChange={(e) => {
                      const nextFormulaId = e.target.value;
                      const nextFormula = formulas.find((formula: any) => String(formula.id) === nextFormulaId);
                      setFormulaId(nextFormulaId);
                      setSelectedColor(getFormulaColorLabel(nextFormula) || '');
                    }}
                    disabled={Boolean(ticket) || loadingFormulas || loadingRegisteredPtis || registeredPtisError}
                    className="w-full !h-12 bg-background border border-border rounded-lg pl-3 pr-10 text-base font-semibold text-foreground focus:ring-2 focus:ring-primary focus:border-primary outline-none transition-all appearance-none cursor-pointer disabled:opacity-60"
                  >
                    <option value="" disabled>-- Seleccione Fórmula --</option>
                    {formulas.map((f: any) => (
                      <option
                        key={f.id}
                        value={f.id}
                        disabled={!registeredPtis.some((pti: any) => Number(pti.formula_id) === Number(f.id))}
                      >
                        {f.code ? `[${f.code}] ` : ''}{f.name} ({f.batch_size_kg || 500} kg)
                        {!registeredPtis.some((pti: any) => Number(pti.formula_id) === Number(f.id)) ? ' — REGISTRA PTI PARA PREPARAR' : ''}
                      </option>
                    ))}
                  </select>
                  <div className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-muted-foreground">
                    <Icon name="expand_more" size={20} />
                  </div>
                </div>

                <div id="mix-output-color-label" className="text-base font-bold text-foreground flex items-center gap-2">
                  <Icon name="palette" size={14} className="text-primary" />
                  Color de producción {formulaColorOptions.length > 0 ? '*' : ''}
                </div>
                {formulaColorOptions.length === 1 ? (
                  <div id="mix-output-color" className="flex min-h-12 items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 text-base font-bold text-foreground" aria-labelledby="mix-output-color-label">
                    <span>{formulaColorOptions[0]}</span>
                    <span className="text-sm font-semibold text-muted-foreground">Definido por fórmula</span>
                  </div>
                ) : (
                  <select
                    id="mix-output-color"
                    aria-labelledby="mix-output-color-label"
                    required={formulaColorOptions.length > 0}
                    value={selectedColor}
                    disabled={Boolean(ticket) || !selectedFormula || formulaColorOptions.length === 0}
                    onChange={(event) => setSelectedColor(event.target.value)}
                    className="w-full !h-12 bg-background border border-border rounded-lg px-3 text-base font-semibold text-foreground focus:ring-2 focus:ring-primary focus:border-primary outline-none disabled:opacity-60"
                  >
                    <option value="">{selectedFormula ? '-- Sin color configurado --' : '-- Seleccione primero una fórmula --'}</option>
                    {formulaColorOptions.map((color) => <option key={color} value={color}>{color}</option>)}
                  </select>
                )}
                {selectedFormula && formulaColorOptions.length > 1 && (
                  <p className="text-sm text-muted-foreground">Selecciona el color de producción para esta fórmula.</p>
                )}

                {loadingFormulas || loadingRegisteredPtis ? (
                  <p role="status" className="text-xs text-muted-foreground">Cargando fórmulas y PTI compatibles…</p>
                ) : registeredPtisError ? (
                  <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                    <span>No se pudo consultar el catálogo de PTI. Reintenta para validar las fórmulas compatibles.</span>
                    <button type="button" onClick={() => void refetchRegisteredPtis()} className="min-h-9 rounded-md border border-destructive/40 px-3 font-bold hover:bg-destructive/10">Reintentar</button>
                  </div>
                ) : null}

                {selectedFormula && !hasLinkedActivePti && !registeredPtisError && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
                    Esta fórmula no tiene un PTI activo enlazado. Regístralo en el catálogo de Extrusión antes de preparar la mezcla.
                  </div>
                )}

                {selectedFormula && formulaItems.some((item: any) => String(item.material_name || item.material?.name || '').toUpperCase().includes('MASTERBATCH')) && (
                  <div className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
                    <span className="font-bold text-foreground">Masterbatch de {getFormulaColorLabel(selectedFormula) || 'la receta'}: </span>
                    {formulaItems.filter((item: any) => String(item.material_name || item.material?.name || '').toUpperCase().includes('MASTERBATCH'))
                      .map((item: any) => `${item.material_name || item.material?.name} (${Number(item.required_quantity || item.quantity || 0).toFixed(2)} kg)`)
                      .join(', ')}
                  </div>
                )}

                {/* Ficha Resumen de Parámetros de la Fórmula */}
                {selectedFormula && (
                  <details className="group rounded-lg border border-border/70 bg-muted/20">
                    <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-bold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                      <span>Detalles de fórmula</span>
                      <Icon name="expand_more" size={20} className="text-muted-foreground transition-transform group-open:rotate-180" />
                    </summary>
                    <div className="grid grid-cols-3 gap-2 border-t border-border/70 p-2">
                    <div className="p-2 rounded-lg bg-muted/40 border border-border/70 text-center">
                      <span className="text-sm font-bold text-muted-foreground block leading-tight">
                        Lote Objetivo
                      </span>
                      <span className="font-mono text-xs font-black text-foreground">
                        {batchTargetKg} Kg
                      </span>
                    </div>
                    <div className="p-2 rounded-lg bg-muted/40 border border-border/70 text-center">
                      <span className="text-sm font-bold text-muted-foreground block leading-tight">
                        {allowCosts ? 'Factor Costo' : 'Esperado'}
                      </span>
                      <span className="font-mono text-xs font-black text-primary">
                        {allowCosts
                          ? `×${Number(selectedFormula.cost_index || 1.15).toFixed(2)}`
                          : `${selectedFormula.expected_yield_kg || 490} Kg`}
                      </span>
                    </div>
                    <div className="p-2 rounded-lg bg-muted/40 border border-border/70 text-center">
                      <span className="text-sm font-bold text-muted-foreground block leading-tight">
                        Rendimiento
                      </span>
                      <span className="font-mono text-xs font-black text-foreground">
                        {selectedFormula.expected_yield_pieces || 4900} car.
                      </span>
                    </div>
                    </div>
                  </details>
                )}
              </div>

              {/* 2. Contenedores Destino (división de un único lote) */}
              <div className="space-y-2.5 pt-3 border-t border-border/60">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-base font-bold text-foreground flex items-center gap-2">
                    <Icon name="inventory_2" size={15} className="text-primary" />
                    <span>Contenedores *</span>
                  </label>
                  <span className="inline-flex items-center gap-1 text-[10px] font-mono font-bold bg-primary/10 text-primary px-2 py-0.5 rounded border border-primary/20 shrink-0">
                    <Icon name="auto_awesome" size={11} />
                    QR VIRGEN
                  </span>
                </div>

                {/* Panel de Distribución de Contenedores */}
                <div className="p-3 rounded-xl bg-card border border-border/80 shadow-2xs space-y-2">
                  {/* Fila 1: Control de Cantidad (Stepper) */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-foreground">
                      Cantidad:
                    </span>
                    <div className="flex items-center gap-1.5 bg-muted/60 border border-border rounded-lg p-1 shadow-2xs">
                      <button
                        type="button"
                        onClick={() => setContainerCount(prev => Math.max(1, prev - 1))}
                        disabled={containerCount <= 1}
                    aria-label="Reducir cantidad de contenedores"
                    className="min-h-12 min-w-12 flex items-center justify-center rounded-md bg-background border border-border/80 hover:bg-muted text-foreground disabled:opacity-50 disabled:cursor-not-allowed font-black text-xl transition-colors shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        title="Reducir un contenedor"
                      >
                        -
                      </button>
                      <span className="w-9 text-center font-mono font-black text-base text-foreground">
                        {containerCount}
                      </span>
                      <button
                        type="button"
                        onClick={() => setContainerCount(prev => Math.min(10, prev + 1))}
                        disabled={containerCount >= 10}
                    aria-label="Aumentar cantidad de contenedores"
                    className="min-h-12 min-w-12 flex items-center justify-center rounded-md bg-background border border-border/80 hover:bg-muted text-foreground disabled:opacity-50 disabled:cursor-not-allowed font-black text-xl transition-colors shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        title="Aumentar un contenedor"
                      >
                        +
                      </button>
                    </div>
                  </div>

                  {/* Fila 2: Indicador de Reparto por Contenedor */}
                  <div className="p-2.5 rounded-lg bg-muted/40 border border-border/60 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-sm font-bold text-muted-foreground block leading-tight">
                        {containerCount === 1 ? 'Contenedor de mezcla' : `${containerCount} contenedores de mezcla`}
                      </span>
                      <div className="flex items-baseline gap-1 mt-0.5">
                        <span className="font-mono text-base font-black text-primary">
                          {weightPerContainerKg.toFixed(2)}
                        </span>
                        <span className="text-xs font-bold text-muted-foreground">kg c/u aprox.</span>
                      </div>
                    </div>

                    <div className="text-right shrink-0 border-l border-border/60 pl-3">
                      <span className="text-sm font-bold text-muted-foreground block leading-tight">
                        Lote Total
                      </span>
                      <span className="font-mono text-sm font-black text-foreground mt-0.5 block">
                        {totalBatchKg.toFixed(2)} Kg
                      </span>
                    </div>
                  </div>

                </div>
              </div>

              {/* 3. Extrusora Destino con Sugerencia Inteligente y Restricciones */}
              <div className="space-y-2.5 pt-3 border-t border-border/60">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-base font-bold text-foreground flex items-center gap-2">
                    <Icon name="precision_manufacturing" size={15} className="text-primary" />
                    <span>Extrusora destino *</span>
                  </label>
                  {suggestedExtruder && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold bg-amber-500/10 text-amber-700 dark:text-amber-300 px-2 py-0.5 rounded border border-amber-500/30 shrink-0">
                      <Icon name="stars" size={12} className="text-amber-500 shrink-0" />
                      Sugerida: {suggestedExtruder.name}
                    </span>
                  )}
                </div>

                {availableExtruders.length === 0 ? (
                  <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-xs font-bold flex items-center gap-2">
                    <Icon name="block" size={16} className="shrink-0 text-red-500" />
                    <span>Receta incompatible: Ninguna extrusora cumple los requerimientos de la matriz técnica para esta fórmula.</span>
                  </div>
                ) : (
                  <div className="relative">
                    <select
                      required
                      value={selectedExtruderId}
                      onChange={(e) => setSelectedExtruderId(e.target.value === 'AUTO' ? 'AUTO' : Number(e.target.value))}
                      className="w-full !h-12 bg-background border border-border rounded-lg pl-3 pr-10 text-base font-semibold text-foreground focus:ring-2 focus:ring-primary focus:border-primary outline-none transition-all appearance-none cursor-pointer"
                    >
                      {isClientFormula(selectedFormula?.code) && <option value="AUTO">Automática — menor carga en el grupo permitido</option>}
                      {availableExtruders.map((ext: any) => {
                        const isSuggested = suggestedExtruder?.id === ext.id;
                        return (
                          <option key={ext.id} value={ext.id}>
                            {ext.name} {isSuggested ? '★ [Sugerida]' : ''} — {ext.type}
                          </option>
                        );
                      })}
                    </select>
                    <div className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-muted-foreground">
                      <Icon name="expand_more" size={20} />
                    </div>
                  </div>
                )}
              </div>

              {/* 4. Silo de Polipropileno (Alimentación Automática a Mezcladora) */}
              <div className="space-y-2.5 pt-3 border-t border-border/60">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-base font-bold text-foreground flex items-center gap-2">
                    <Icon name="propane_tank" size={15} className="text-primary" />
                    <span>Origen del PP</span>
                  </label>
                  {selectedSilo && (
                    <Badge
                      variant={ppMustRequestFromWarehouse ? 'destructive' : hasSufficientPpInSilo ? 'success' : 'destructive'}
                      className="text-[10px] font-mono font-bold shrink-0"
                    >
                      {ppMustRequestFromWarehouse ? 'ODC DE COSTALES REQUERIDA' : ppSiloRequiredKg <= 0.0005 ? '✅ CUBIERTO EN WIP' : hasSufficientPpInSilo ? '✅ WIP + SILOS LISTOS' : '⚠️ REVISAR SILOS'}
                    </Badge>
                  )}
                </div>

                {ppMustRequestFromWarehouse ? (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm font-semibold text-amber-800 dark:text-amber-200">
                    Almacén tiene <strong>{ppWarehousePackageAvailableKg.toLocaleString()} kg</strong> de PP disponibles para surtir por ODC. Solicítalos y confirma su ingreso a WIP primero; se respetarán FIFO y las presentaciones registradas. El silo solo cubrirá el faltante posterior.
                  </div>
                ) : ppSiloRequiredKg <= 0.0005 ? (
                  <div className="p-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-sm font-semibold text-emerald-800 dark:text-emerald-200">
                    El PP requerido está cubierto por costales con QR hijo en WIP. No se descontará PP de silos para esta mezcla.
                  </div>
                ) : silos.length === 0 ? (
                  <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs font-bold flex items-center gap-2">
                    <Icon name="warning" size={16} className="shrink-0" />
                    <span>No hay silos designados para alimentar la mezcladora. En Control de Silos, edita y marca los dos silos físicos de PP.</span>
                  </div>
                ) : (
                  <div className={`p-3 rounded-xl border space-y-3 ${hasSufficientPpInSilo ? 'bg-emerald-500/10 border-emerald-500/30' : 'bg-amber-500/10 border-amber-500/40'}`}>
                    <div className="text-xs text-foreground">
                      PP de receta: <strong>{ppRequiredKg.toFixed(2)} kg</strong> · Costales/WIP: <strong>{ppWipDoseRequiredKg.toFixed(2)} kg</strong> · A cubrir desde silos: <strong>{ppSiloRequiredKg.toFixed(2)} kg</strong>.
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {silos.map((silo: any, siloIndex: number) => (
                        <div key={silo.id ?? `silo-${silo.code ?? 'sin-codigo'}-${siloIndex}`} className="rounded-lg bg-background/70 border border-border p-2 text-xs">
                          <strong>{silo.code} · {silo.name}</strong>
                          <div className="text-muted-foreground">Disponible: {Number(silo.current_stock_kg || 0).toLocaleString()} kg</div>
                        </div>
                      ))}
                    </div>
                    <div className={`text-[11px] font-bold ${hasSufficientPpInSilo ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}`}>
                      {ppSiloRequiredKg <= 0.0005 ? 'No se requiere consumo de silo.' : silos.length !== 2 ? `Se requieren exactamente 2 silos activos para el faltante; hay ${silos.length}.` : hasSufficientPpInSilo ? `Stock combinado: ${ppSiloStockKg.toLocaleString()} kg · alcanza para el faltante.` : `Stock combinado insuficiente para el faltante: ${ppSiloStockKg.toLocaleString()} kg disponibles.`}
                    </div>
                  </div>
                )}
              </div>

              {/* 5. Observaciones del Operador */}
              <div className="pt-3 border-t border-border/60">
                <details className="group">
                  <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-1 text-base font-bold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <span className="flex items-center gap-2"><Icon name="edit_note" size={18} className="text-muted-foreground" />Agregar nota (opcional)</span>
                    <Icon name="expand_more" size={20} className="text-muted-foreground transition-transform group-open:rotate-180" />
                  </summary>
                  <label className="mt-2 block space-y-1.5 text-sm font-semibold text-muted-foreground">
                    Nota para el registro de mezcla
                    <textarea
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      rows={2}
                      className="w-full min-h-20 bg-background border border-border rounded-lg p-3 text-base text-foreground focus:ring-2 focus:ring-primary focus:border-primary outline-none resize-y font-medium placeholder:text-muted-foreground/60 transition-colors"
                      placeholder="Escribe una observación si hace falta"
                    />
                  </label>
                </details>
              </div>
            </div>
          </div>
          ) : null}
        </div>

        {/* Columna Derecha: Insumos Requeridos y Surtido */}
        <div className={`${mixingStep === 1 ? 'hidden' : 'lg:col-span-12'} space-y-4`}>
          {mixingStep === 1 ? (
            null
          ) : (
          <>
          <section className="space-y-3 rounded-xl border border-primary/25 bg-primary/5 p-4" aria-label="Identificación de contenedores de mezcla">
            <div>
              <h3 className="text-base font-bold text-foreground">Identifica los contenedores de esta mezcla</h3>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">Escanea un QR virgen por contenedor. El escaneo solo lo deja seleccionado en esta pantalla; su estado e información cambian únicamente cuando se confirma y registra la mezcla.</p>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {Array.from({ length: containerCount }, (_, index) => {
                const qrCode = containerQrCodes[index] || '';
                return (
                  <div key={`container-qr-${index}`} className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background p-2">
                    <div className="min-w-0 flex-1">
                      <span className="block text-xs font-bold text-muted-foreground">CONTENEDOR {index + 1}</span>
                      <span className={`block truncate font-mono text-sm font-semibold ${qrCode ? 'text-foreground' : 'text-amber-700'}`} title={qrCode || undefined}>
                        {qrCode || 'QR pendiente de escaneo'}
                      </span>
                    </div>
                    <Button type="button" variant={qrCode ? 'outline' : 'default'} disabled={isValidatingContainerQr} onClick={() => { setContainerScanIndex(index); setIsMixingCameraOpen(true); }} className="min-h-11 shrink-0 gap-1.5 px-3 text-sm font-bold">
                      <Icon name="qr_code_scanner" size={17} /> {isValidatingContainerQr ? 'Validando…' : qrCode ? 'Cambiar' : 'Escanear'}
                    </Button>
                  </div>
                );
              })}
            </div>
            <p className={`text-sm font-bold ${containerQrCodes.length === containerCount && containerQrCodes.every(Boolean) ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>
              {containerQrCodes.length === containerCount && containerQrCodes.every(Boolean)
                ? `${containerCount} de ${containerCount} QR listos para asignar.`
                : `${containerQrCodes.filter(Boolean).length} de ${containerCount} QR escaneados.`}
            </p>
          </section>

          <section aria-label="Resumen de la mezcla seleccionada" className="rounded-xl border border-border bg-card p-4 sm:flex sm:items-center sm:justify-between sm:gap-5">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-muted-foreground">Preparando</p>
              <h3 className="mt-1 break-words text-lg font-black leading-snug text-foreground">{selectedFormula?.name || 'Fórmula pendiente'}</h3>
              {selectedFormula?.code && <p className="mt-1 text-sm text-muted-foreground">{selectedFormula.code}</p>}
              <dl className="mt-3 grid grid-cols-2 gap-2 sm:mt-2 sm:flex sm:flex-wrap sm:gap-2">
                <div className="rounded-lg bg-muted/50 px-3 py-2 sm:min-w-36"><dt className="text-sm font-semibold text-muted-foreground">Destino</dt><dd className="mt-0.5 text-base font-bold text-foreground">{selectedExtruderId === 'AUTO' ? suggestedExtruder?.name || 'Automática' : machines.find((machine: any) => Number(machine.id) === Number(selectedExtruderId))?.name || 'Por asignar'}</dd></div>
                <div className="rounded-lg bg-muted/50 px-3 py-2 sm:min-w-36"><dt className="text-sm font-semibold text-muted-foreground">Lote</dt><dd className="mt-0.5 text-base font-bold tabular-nums text-foreground">{containerCount} × {weightPerContainerKg.toFixed(2)} kg</dd></div>
              </dl>
            </div>
            <Button type="button" variant="outline" onClick={() => setMixingStep(1)} className="mt-3 min-h-12 w-full shrink-0 gap-2 font-bold sm:mt-0 sm:w-auto">
              <Icon name="edit" size={17} /> Cambiar configuración
            </Button>
          </section>

          <section aria-label="Balance de la mezcla" className="rounded-xl border border-border bg-card p-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <span className="flex items-center gap-1.5 text-base font-bold text-foreground"><Icon name="scale" size={18} className="text-primary" /> Balance del lote</span>
              <span className={`w-fit rounded border px-2.5 py-1 font-mono text-base font-bold tabular-nums ${isBatchBalanced ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'border-primary/20 bg-primary/10 text-primary'}`}>
                {(ppPreviouslyConsumedSiloKg + ppScannedWipKg + (hasSufficientPpInSilo ? ppSiloRequiredKg : 0) + totalScannedNonPpKg).toFixed(2)} / {totalBatchKg.toFixed(2)} kg ({progressPercent}%)
              </span>
            </div>
            <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full border border-border/40 bg-muted/60">
              <div className={`h-full transition-all duration-300 ${isBatchBalanced ? 'bg-emerald-500' : 'bg-primary'}`} style={{ width: `${Math.min(100, progressPercent)}%` }} />
            </div>
            <div className="mt-2 flex flex-col gap-1 text-sm font-medium text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
              <span>{ppMustRequestFromWarehouse ? `PP: ODC pendiente para ${ppWarehousePackageAvailableKg.toLocaleString()} kg disponibles en costales de Almacén; primero deben llegar a WIP.` : `PP: ${ppWipDoseRequiredKg.toFixed(2)} kg de costales/WIP + ${ppSiloRequiredKg.toFixed(2)} kg de silo${ppPreviouslyConsumedSiloKg > 0.005 ? ` · ${ppPreviouslyConsumedSiloKg.toFixed(2)} kg de silo ya consumidos` : ''}`}</span>
              <span>Aditivos escaneados: {totalScannedNonPpKg.toFixed(2)} / {nonPpRequiredKg.toFixed(2)} kg</span>
            </div>
          </section>

          {formulaDetails && (
            <div className={`rounded-xl border p-3.5 sm:p-4 ${allWipAvailable ? 'border-emerald-500/30 bg-emerald-500/10' : 'border-amber-500/35 bg-amber-500/10'}`}>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-start gap-3">
                  <span className={`rounded-lg border p-2 ${allWipAvailable ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-800 dark:text-emerald-200' : 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-200'}`}>
                    <Icon name={allWipAvailable ? 'verified' : 'info'} size={21} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="text-base font-bold leading-snug text-foreground">{!hasFormulaIngredients ? 'Fórmula incompleta' : allWipAvailable ? 'Insumos disponibles para preparar' : 'Se requiere surtido de Almacén'}</h4>
                      <Badge variant={hasFormulaIngredients && allWipAvailable ? 'success' : 'warning'} className="shrink-0 px-2 py-0.5 text-xs font-bold">{!hasFormulaIngredients ? 'Sin insumos configurados' : allWipAvailable ? 'Listo para preparar' : 'Requiere surtido'}</Badge>
                    </div>
                    <p className="mt-0.5 text-sm leading-relaxed text-foreground/90">
                      {!hasFormulaIngredients ? 'Esta fórmula no tiene insumos definidos. Solicita a Administración de Extrusión revisar la receta antes de preparar.' : allWipAvailable ? 'El WIP cubre los insumos requeridos; el PP se completa con silos si queda faltante.' : 'Solicita a Almacén los insumos faltantes. El PP disponible debe recibirse por ODC antes de consumir silo.'}
                    </p>
                  </div>
                </div>
                {hasFormulaIngredients && !allWipAvailable && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => handleOpenOdcModal('missing')}
                    variant="outline"
                    className="min-h-12 w-full gap-2 border-amber-500/40 px-4 text-sm font-bold text-amber-950 hover:bg-amber-500/10 dark:text-amber-100 sm:w-auto"
                    title="Crear ODC hacia Almacén con los faltantes de la fórmula (cantidades editables)"
                  >
                    <Icon name="post_add" size={17} /> Solicitar faltantes
                  </Button>
                )}
              </div>
            </div>
          )}
          <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden flex flex-col">
            <div className="px-4 py-3 bg-muted/30 border-b border-border flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2 font-bold text-base text-foreground shrink-0">
                <Icon name="checklist" size={18} className="text-primary shrink-0" />
                <div className="min-w-0">
                  <span className="block">2. Preparar insumos</span>
                  <span className="mt-0.5 block truncate text-sm font-medium text-muted-foreground">{selectedFormula?.name || 'Materiales de la fórmula seleccionada'}</span>
                </div>
              </div>
              <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto lg:flex-nowrap shrink-0">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => handleOpenScanner()}
                  className="order-1 min-h-12 w-full gap-2 px-3 text-base font-bold bg-primary text-primary-foreground hover:bg-primary/90 shadow-xs sm:order-1 lg:w-auto"
                  title="Abrir cámara para escanear QR Hijo (-SN)"
                >
                  <Icon name="photo_camera" size={15} />
                  <span>Escanear QR hijo</span>
                </Button>
              </div>
            </div>

            {/* Tabla de Insumos Requeridos por Fórmula */}
            <div className="p-4 space-y-3">
              {formulaDetailsError && (
                <div role="alert" className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between">
                  <span>No se pudo actualizar el WIP de esta fórmula. Las existencias podrían estar desactualizadas; vuelve a consultar antes de preparar la mezcla.</span>
                  <Button type="button" variant="outline" onClick={() => refetchFormulaDetails()} className="min-h-11 shrink-0 border-destructive/40 text-destructive">
                    Reintentar consulta
                  </Button>
                </div>
              )}
              {loadingDetails ? (
                <div className="py-8 text-center text-muted-foreground flex flex-col items-center gap-2">
                  <Icon name="progress_activity" size={24} className="animate-spin text-primary" />
                  <span className="text-xs font-semibold">Verificando materiales y existencias WIP...</span>
                </div>
              ) : formulaItems.length === 0 ? (
                <div className="py-6 text-center text-muted-foreground text-xs">
                  Selecciona una fórmula para visualizar los insumos requeridos.
                </div>
              ) : (
                <>
                <div className="space-y-3 xl:hidden">
                  {formulaItems.map((item: any) => {
                    const allowedIds = new Set((item.allowed_material_ids || [item.material_id]).map(Number));
                    const dosed = inputs.reduce((sum, input) => allowedIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
                    const req = requiredKgPerBatch(item);
                    const wip = isPpMaterial(item) ? getPpWipCoverageKg(item) : Number(item.available_wip_kg || 0);
                    const physicalWip = Number(item.physical_wip_kg ?? wip);
                    const unscannableWip = Number(item.unscannable_wip_kg || 0);
                    const isSufficient = wip + 0.005 >= req;
                    const wipMissing = Math.max(0, Number((req - wip).toFixed(2)));
                    const isComplete = Math.abs(dosed - req) < 0.05;
                    const isExcess = dosed > req + 0.05;
                    const isSiloItem = isPpMaterial(item);
                    const { remainingFifoList, nextFifoSack } = getMaterialFifoState(item);

                    return (
                      <details key={item.id || item.material_id} className={`group min-w-0 rounded-xl border border-border ${isSiloItem ? 'bg-emerald-500/5' : 'bg-background'}`}>
                        <summary className="cursor-pointer list-none rounded-xl p-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                          <div className="flex min-w-0 items-center justify-between gap-2">
                            <h4 className="min-w-0 break-words text-base font-bold leading-snug text-foreground">{item.material_name}</h4>
                            {isSiloItem ? (
                              <Badge variant={hasSufficientPpInSilo ? 'success' : 'destructive'} className="min-h-8 shrink-0 px-2 text-sm font-bold">
                                {ppSiloRequiredKg <= 0.0005 ? 'Costales listos' : hasSufficientPpInSilo ? 'WIP + silo' : 'Falta PP'}
                              </Badge>
                            ) : isExcess ? (
                              <Badge variant="destructive" className="min-h-8 shrink-0 px-2 text-sm font-bold">Exceso</Badge>
                            ) : isComplete ? (
                              <Badge variant="success" className="min-h-8 shrink-0 px-2 text-sm font-bold">Completo</Badge>
                            ) : dosed > 0.005 ? (
                              <Badge variant="warning" className="min-h-8 shrink-0 px-2 text-sm font-bold">Faltan {Math.max(0, req - dosed).toFixed(2)} kg</Badge>
                            ) : wipMissing > 0.005 ? (
                              <Badge variant="warning" className="min-h-8 shrink-0 px-2 text-sm font-bold">Faltan {wipMissing.toFixed(2)} kg</Badge>
                            ) : (
                              <Badge variant="success" className="min-h-8 shrink-0 px-2 text-sm font-bold">Listo</Badge>
                            )}
                            <Icon name="expand_more" size={20} className="shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
                          </div>
                          <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
                            <span className="text-muted-foreground">Requerido <strong className="font-mono text-foreground">{req.toFixed(2)} kg</strong></span>
                            <span className="text-muted-foreground">{isSiloItem ? 'Costal dosificado' : 'Dosificado'} <strong className="font-mono text-foreground">{`${dosed.toFixed(2)} kg`}</strong></span>
                          </div>
                        </summary>

                        <div className="space-y-3 px-3.5 pb-3.5">
                          {(item.material_code || item.equivalenceTag?.name) && (
                            <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                              {item.material_code && <span className="rounded border border-border bg-muted/60 px-2 py-1 font-mono text-sm text-foreground">{item.material_code}</span>}
                              {item.equivalenceTag?.name && <span className="text-sm text-muted-foreground">Equivalentes: {item.equivalenceTag.name}</span>}
                            </div>
                          )}
                        <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border-y border-border/70 py-3 text-sm">
                          <div>
                            <dt className="font-semibold text-muted-foreground">Requerido</dt>
                            <dd className="font-mono text-base font-bold text-foreground">{req.toFixed(2)} kg</dd>
                          </div>
                          <div>
                            <dt className="font-semibold text-muted-foreground">Disponible</dt>
                            <dd className={`font-mono text-base font-bold ${isSiloItem ? (hasSufficientPpInSilo ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400') : (isSufficient ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}`}>
                              {isSiloItem ? `${wip.toFixed(2)} kg en WIP · ${ppSiloStockKg.toLocaleString()} kg en silos` : `${wip.toFixed(2)} kg en WIP`}
                            </dd>
                            {!isSiloItem && unscannableWip > 0.005 && <dd className="text-sm font-medium text-amber-600 dark:text-amber-400">{unscannableWip.toFixed(2)} kg sin QR activo</dd>}
                          </div>
                          <div className="col-span-2">
                            <dt className="font-semibold text-muted-foreground">Dosificado</dt>
                            <dd className="font-mono text-base font-bold text-foreground">{dosed.toFixed(2)} kg en WIP{isSiloItem && ppSiloRequiredKg > 0.0005 ? ` · ${ppSiloRequiredKg.toFixed(2)} kg desde silo al registrar` : ''}</dd>
                          </div>
                        </dl>

                        {isSiloItem ? (
                          <p className="mt-3 flex items-start gap-2 text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                            <Icon name="hub" size={18} className="mt-0.5 shrink-0" />
                            {ppMustRequestFromWarehouse
                              ? 'Hay costales de PP en Almacén: solicita su traslado por ODC y confírmalos en WIP antes de usar silo.'
                              : `${ppWipDoseRequiredKg.toFixed(2)} kg se toman de costales/WIP${ppSiloRequiredKg > 0.0005 ? ` y ${ppSiloRequiredKg.toFixed(2)} kg se alimentan desde silo` : ''}.`}
                          </p>
                        ) : nextFifoSack ? (
                          <p className="mt-3 break-words rounded-lg border border-blue-500/30 bg-blue-500/10 p-2.5 text-sm font-semibold text-blue-800 dark:text-blue-200">
                            Siguiente por FIFO: <span className="font-mono font-bold">{nextFifoSack.qr_code}</span> · {nextFifoSack.amount || 0} kg
                            {remainingFifoList.length > 1 ? ` · ${remainingFifoList.length - 1} más en cola` : ''}
                          </p>
                        ) : (
                          <p className="mt-3 text-sm text-muted-foreground">
                            {physicalWip > 0.005 ? `${unscannableWip.toFixed(2)} kg en WIP no cuentan porque no tienen QR activo.` : 'No hay sacos con QR activo en WIP.'}
                          </p>
                        )}

                        {(
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => handleOpenScanner({
                              id: item.material_id,
                              ingredient_id: item.id,
                              allowed_material_ids: item.allowed_material_ids || [item.material_id],
                              name: item.material_name,
                              required: req,
                              suggested_fifo_qr: nextFifoSack?.qr_code || item.suggested_fifo_qr,
                              suggested_fifo_amount: nextFifoSack ? Number(nextFifoSack.amount) : item.suggested_fifo_amount,
                              fifo_qrs: remainingFifoList
                            })}
                            className="mt-3 min-h-12 w-full gap-2 text-base font-bold"
                          >
                            <Icon name="photo_camera" size={18} />
                            Escanear costal/WIP
                          </Button>
                        )}
                        </div>
                      </details>
                    );
                  })}
                </div>

                <div className="hidden xl:block min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-xs">
                  <table className="w-full table-fixed text-sm text-left">
                    <thead className="bg-muted/50 text-muted-foreground font-bold border-b border-border uppercase text-[10px] tracking-wider">
                      <tr>
                        <th className="w-[27%] px-3 py-3">Material</th>
                        <th className="w-[10%] px-2 py-3 text-right">Requerido</th>
                        <th className="w-[16%] px-2 py-3 text-right">Stock WIP</th>
                        <th className="w-[12%] px-2 py-3 text-right">Dosificado</th>
                        <th className="w-[19%] px-2 py-3 text-center">Estado</th>
                        <th className="w-[16%] px-2 py-3 text-center">Acción</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {formulaItems.map((item: any) => {
                        const allowedIds = new Set((item.allowed_material_ids || [item.material_id]).map(Number));
                        const dosed = inputs.reduce((sum, input) => allowedIds.has(Number(input.material_id)) ? sum + Number(input.quantity || 0) : sum, 0);
                        const req = requiredKgPerBatch(item);
                        const wip = isPpMaterial(item) ? getPpWipCoverageKg(item) : Number(item.available_wip_kg || 0);
                        const physicalWip = Number(item.physical_wip_kg ?? wip);
                        const unscannableWip = Number(item.unscannable_wip_kg || 0);
                        const isSufficient = wip + 0.005 >= req;
                        const wipMissing = Math.max(0, Number((req - wip).toFixed(2)));
                        const isComplete = Math.abs(dosed - req) < 0.05;
                        const isExcess = dosed > req + 0.05;
                        const isPp = isPpMaterial(item);
                        const isSiloItem = isPp;
                        const { remainingFifoList, nextFifoSack } = getMaterialFifoState(item);

                        return (
                          <tr key={item.id || item.material_id} className={`transition-colors ${isSiloItem ? 'bg-emerald-500/5 hover:bg-emerald-500/10' : 'hover:bg-muted/20'}`}>
                            <td className="min-w-0 px-3 py-3 align-top">
                              <div className="flex min-w-0 flex-wrap items-start gap-2">
                                <span className="min-w-0 break-words font-bold text-foreground text-sm">{item.material_name}</span>
                                {isSiloItem && (
                                  <Badge variant="outline" className="max-w-full whitespace-normal text-left font-mono text-[10px] font-bold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30">
                                    PP · COSTAL + SILO
                                  </Badge>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 flex-wrap mt-1">
                                {item.material_code && (
                                  <span className="max-w-full break-all font-mono text-[10px] text-muted-foreground bg-muted/60 px-1.5 py-0.5 rounded border border-border/50">
                                    {item.material_code}
                                  </span>
                                )}
                                {item.equivalenceTag?.name && (
                                  <Badge variant="outline" className="text-[9px]">Equivalentes: {item.equivalenceTag.name}</Badge>
                                )}
                                {isSiloItem ? (
                                  <span className="text-[10px] text-emerald-700 dark:text-emerald-300 font-semibold flex items-center gap-1">
                                    <Icon name="hub" size={11} />
                                    <span>Prioridad: costal/WIP por QR hijo; el silo cubre solo el faltante.</span>
                                  </span>
                                ) : nextFifoSack ? (
                                  <span
                                    className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 break-all font-mono text-[10px] font-bold px-2 py-0.5 rounded-md bg-blue-500/10 text-blue-700 dark:text-blue-300 border border-blue-500/30"
                                    title={`Próximo saco según orden FIFO en piso: ${nextFifoSack.qr_code} (${nextFifoSack.amount || 0} kg). Total disponibles en piso: ${remainingFifoList.length} sacos.`}
                                  >
                                    <Icon name="history" size={12} className="text-blue-500 shrink-0" />
                                    <span>FIFO: {nextFifoSack.qr_code}</span>
                                    {nextFifoSack.amount && (
                                      <span className="text-blue-800 dark:text-blue-200 font-black">({nextFifoSack.amount}k)</span>
                                    )}
                                    {remainingFifoList.length > 1 && (
                                      <span className="text-[9px] font-semibold text-blue-600/80 dark:text-blue-400/80 ml-1">
                                        +{remainingFifoList.length - 1} en cola
                                      </span>
                                    )}
                                  </span>
                                ) : (
                                  <span className={`text-[10px] italic font-medium break-words ${physicalWip > 0.005 ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground/70'}`}>
                                    {physicalWip > 0.005
                                      ? `(${unscannableWip.toFixed(2)} kg en WIP sin QR hijo activo)`
                                      : '(Sin sacos con QR en WIP)'}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3 text-right font-mono font-bold text-foreground whitespace-nowrap w-24">
                              {req.toFixed(2)} kg
                            </td>
                            <td className="px-3 py-3 text-right whitespace-nowrap w-28">
                              {isSiloItem ? (
                                <div>
                                  <span className={`font-mono text-xs font-bold block ${
                                    hasSufficientPpInSilo ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600'
                                  }`}>
                                    {wip.toFixed(2)} kg WIP · {ppSiloStockKg.toLocaleString()} kg silo
                                  </span>
                                  <span className="text-[9px] font-bold uppercase tracking-wider text-muted-foreground block">
                                    WIP en costales y stock agregado en silos
                                  </span>
                                </div>
                              ) : (
                                <div>
                                  <span className={`font-mono text-xs font-bold block ${
                                    (isSiloItem ? hasSufficientPpInSilo : isSufficient) ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                                  }`}>
                                    {wip.toFixed(2)} kg
                                  </span>
                                  <span className={`text-[9px] font-bold uppercase tracking-wider block ${
                                    (isSiloItem ? hasSufficientPpInSilo : isSufficient) ? 'text-emerald-600' : 'text-rose-600'
                                  }`}>
                                    {isSiloItem ? (hasSufficientPpInSilo ? 'Cobertura total WIP + silo' : 'Falta cobertura total') : (isSufficient ? 'Disponible con QR' : 'Disponible con QR insuficiente')}
                                  </span>
                                  {unscannableWip > 0.005 && (
                                    <span
                                      className="text-[9px] font-bold text-amber-600 dark:text-amber-400 block"
                                      title={`${physicalWip.toFixed(2)} kg físicos en WIP; ${unscannableWip.toFixed(2)} kg no están respaldados por un QR hijo activo.`}
                                    >
                                      {unscannableWip.toFixed(2)} kg sin QR válido
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-3 text-right font-mono font-bold whitespace-nowrap w-24">
                              {isSiloItem ? (
                                <span className="text-emerald-600 dark:text-emerald-400 text-xs font-bold font-mono">
                                  {dosed.toFixed(2)} kg WIP{isSiloItem && ppSiloRequiredKg > 0.0005 ? ` + ${ppSiloRequiredKg.toFixed(2)} kg silo` : ''}
                                </span>
                              ) : (
                                <span className={
                                  isComplete
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : isExcess
                                    ? 'text-rose-600 dark:text-rose-400'
                                    : dosed > 0
                                    ? 'text-primary'
                                    : 'text-muted-foreground'
                                }>
                                  {dosed.toFixed(2)} kg
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-3 text-center whitespace-nowrap w-28">
                              {isSiloItem ? (
                                <Badge
                                  variant={hasSufficientPpInSilo && ppWipBalanced ? 'success' : 'destructive'}
                                  className="text-[10px] font-bold px-2 py-0.5"
                                >
                                  {hasSufficientPpInSilo && ppWipBalanced ? '✅ PP LISTO' : !ppWipBalanced ? '⚠️ DOSIFICAR WIP' : '⚠️ SILO INSUF.'}
                                </Badge>
                              ) : isExcess ? (
                                <Badge variant="destructive" className="text-[10px] font-bold px-2 py-0.5">EXCESO</Badge>
                              ) : isComplete ? (
                                <Badge variant="success" className="text-[10px] font-bold px-2 py-0.5">COMPLETO</Badge>
                              ) : dosed > 0.005 ? (
                                <Badge
                                  variant="warning"
                                  className="text-[10px] font-bold px-2 py-0.5"
                                  title={`Falta dosificar ${Math.max(0, req - dosed).toFixed(2)} kg. WIP requerido: ${req.toFixed(2)} kg; disponible: ${wip.toFixed(2)} kg.`}
                                >DOSIF. {Math.max(0, req - dosed).toFixed(2)} kg</Badge>
                              ) : wipMissing > 0.005 ? (
                                <Badge
                                  variant="warning"
                                  className="text-[10px] font-bold px-2 py-0.5"
                                  title={`Faltan ${wipMissing.toFixed(2)} kg en WIP (requerido ${req.toFixed(2)} kg - disponible ${wip.toFixed(2)} kg)`}
                                >
                                  FALTAN {wipMissing.toFixed(2)} kg
                                </Badge>
                              ) : (
                                <Badge
                                  variant="success"
                                  className="text-[10px] font-bold px-2 py-0.5"
                                  title={`WIP suficiente: ${wip.toFixed(2)} kg disponibles para ${req.toFixed(2)} kg requeridos.`}
                                >LISTO PARA DOSIFICAR</Badge>
                              )}
                            </td>
                            <td className="px-3 py-3 text-center whitespace-nowrap w-28">
                              {(
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleOpenScanner({
                                    id: item.material_id,
                                    ingredient_id: item.id,
                                    allowed_material_ids: item.allowed_material_ids || [item.material_id],
                                    name: item.material_name,
                                    required: req,
                                    suggested_fifo_qr: nextFifoSack?.qr_code || item.suggested_fifo_qr,
                                    suggested_fifo_amount: nextFifoSack ? Number(nextFifoSack.amount) : item.suggested_fifo_amount,
                                    fifo_qrs: remainingFifoList
                                  })}
                                  className="!h-8 px-3 text-xs font-bold gap-1.5 border-border hover:bg-primary/10 hover:border-primary/40 hover:text-primary transition-colors whitespace-nowrap shrink-0 min-w-[92px] inline-flex items-center justify-center"
                                  title={
                                    nextFifoSack
                                      ? `Abrir escáner para registrar FIFO: ${nextFifoSack.qr_code} (${nextFifoSack.amount} kg)`
                                      : `Abrir escáner para escanear QR de ${item.material_name}`
                                  }
                                >
                                  <Icon name="photo_camera" size={14} className="text-primary shrink-0" />
                                  <span>Agregar WIP</span>
                                </Button>
                              )}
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

            {/* Insumos Escaneados (Lista de QRs Hijos agregados) */}
            <div className="px-4 pb-4 pt-2.5 border-t border-border">
              <div className="mb-3 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
                <span className="flex items-center gap-1.5 text-base font-bold text-foreground">
                  <Icon name="verified" size={15} className="text-emerald-500" />
                  Insumos escaneados ({inputs.length})
                </span>
                <span className="text-sm font-semibold text-muted-foreground">
                  Dosificado: <span className="font-mono font-bold text-primary">{totalScannedNonPpKg.toFixed(2)} / {nonPpRequiredKg.toFixed(2)} kg</span>
                </span>
              </div>

              <div className="space-y-2 xl:hidden">
                {inputs.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border p-4 text-center text-base text-muted-foreground">
                    Aún no agregas insumos. Escanea un QR hijo desde la lista de materiales.
                  </p>
                ) : inputs.map((inp, idx) => (
                  <article key={`${inp.qr_code}-${idx}`} className="flex min-w-0 items-start justify-between gap-3 rounded-lg border border-border bg-background p-3">
                    <div className="min-w-0 space-y-1">
                      <h5 className="break-words text-base font-bold text-foreground">{inp.material_name || 'Insumo'}</h5>
                      <p className="break-all font-mono text-sm font-semibold text-primary">{inp.qr_code}</p>
                      <p className="font-mono text-base font-bold text-foreground">{Number(inp.quantity).toFixed(2)} kg</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeInput(idx)}
                      aria-label={`Quitar ${inp.material_name || 'insumo'} ${inp.qr_code}`}
                      disabled={consumedQrCodes.has((inp.qr_code || '').trim().toUpperCase())}
                      title={consumedQrCodes.has((inp.qr_code || '').trim().toUpperCase()) ? 'Ya consumido y descontado del WIP' : 'Quitar del borrador'}
                      className="inline-flex min-h-12 min-w-12 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground transition-colors hover:border-destructive hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Icon name={consumedQrCodes.has((inp.qr_code || '').trim().toUpperCase()) ? 'lock' : 'delete'} size={18} />
                    </button>
                  </article>
                ))}
              </div>

              <div className="hidden xl:block min-w-0 rounded-xl border border-border bg-background max-h-[220px] overflow-y-auto overflow-x-hidden shadow-xs">
                <table className="w-full table-fixed text-sm text-left">
                  <thead className="bg-muted/40 text-muted-foreground font-semibold border-b border-border sticky top-0 z-10 text-[10px] uppercase">
                    <tr>
                      <th className="w-[38%] px-3 py-2">QR Hijo (-SN)</th>
                      <th className="w-[32%] px-3 py-2">Material</th>
                      <th className="w-[20%] px-3 py-2 text-right">Dosificado</th>
                      <th className="w-[10%] px-2 py-2 text-center">Quitar</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {inputs.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-3 py-4 text-center text-muted-foreground text-[11px]">
                          No hay insumos escaneados. Haz clic en "Escanear QR Hijo" o en "Agregar" en la tabla superior.
                        </td>
                      </tr>
                    ) : (
                      inputs.map((inp, idx) => (
                        <tr key={idx} className="hover:bg-muted/20">
                          <td className="break-all px-3 py-2 font-mono font-bold text-foreground uppercase">
                            {inp.qr_code}
                          </td>
                          <td className="break-words px-3 py-2 font-semibold text-foreground">
                            {inp.material_name || 'Insumo'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-bold text-foreground">
                            {Number(inp.quantity).toFixed(2)} kg
                          </td>
                          <td className="px-3 py-2 text-center">
                            <button
                              type="button"
                              onClick={() => removeInput(idx)}
                              disabled={consumedQrCodes.has((inp.qr_code || '').trim().toUpperCase())}
                              className="text-muted-foreground hover:text-destructive disabled:cursor-not-allowed disabled:opacity-40 p-1 rounded transition-colors"
                              title={consumedQrCodes.has((inp.qr_code || '').trim().toUpperCase()) ? 'Ya consumido y descontado del WIP' : 'Eliminar insumo'}
                            >
                              <Icon name={consumedQrCodes.has((inp.qr_code || '').trim().toUpperCase()) ? 'lock' : 'delete'} size={15} />
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
          </>
          )}
        </div>
      </div>

      {mixingStep === 1 && (
        <section aria-labelledby="mixing-summary-title" className="rounded-xl border border-border bg-card p-4 sm:p-5">
          <div className="mb-3 flex items-center gap-2">
            <Icon name="fact_check" size={20} className="text-primary" />
            <h3 id="mixing-summary-title" className="text-base font-bold text-foreground">Confirma el lote</h3>
          </div>
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="min-w-0 border-t border-border pt-2 sm:border-l-0 sm:border-t-0 sm:pt-0">
              <dt className="text-sm font-semibold text-muted-foreground">Fórmula</dt>
              <dd className="mt-1 break-words text-base font-bold leading-snug text-foreground">{selectedFormula?.name || 'Selecciona una fórmula'}</dd>
              {selectedFormula?.code && <dd className="mt-0.5 text-sm text-muted-foreground">{selectedFormula.code}</dd>}
            </div>
            <div className="border-t border-border pt-2 sm:border-t-0 sm:border-l sm:pl-4 sm:pt-0">
              <dt className="text-sm font-semibold text-muted-foreground">Extrusora destino</dt>
              <dd className="mt-1 text-base font-bold text-foreground">{selectedExtruderId === 'AUTO' ? suggestedExtruder?.name || 'Automática' : machines.find((machine: any) => Number(machine.id) === Number(selectedExtruderId))?.name || 'Por asignar'}</dd>
            </div>
            <div className="border-t border-border pt-2 sm:border-t-0 sm:border-l sm:pl-4 sm:pt-0">
              <dt className="text-sm font-semibold text-muted-foreground">Cantidad del lote</dt>
              <dd className="mt-1 text-base font-bold tabular-nums text-foreground">{containerCount} {containerCount === 1 ? 'contenedor' : 'contenedores'} · {totalBatchKg} kg</dd>
              <dd className="mt-0.5 text-sm text-muted-foreground">{weightPerContainerKg.toFixed(0)} kg aprox. por contenedor</dd>
            </div>
          </dl>
        </section>
      )}

      {mixingStep === 2 && (
        <p className="flex items-start gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-sm leading-relaxed text-muted-foreground">
          <Icon name="info" size={17} className="mt-0.5 shrink-0 text-primary" />
          <span><strong className="text-foreground">Pausar</strong> conserva la configuración y los QR capturados sin descontar stock. Si ya dosificaste físicamente los aditivos, usa <strong className="text-foreground">Pausar + descontar</strong>. El PP de silos se descuenta al confirmar la mezcla final.</span>
        </p>
      )}

      {/* Footer de Acciones y Guardado */}
      <div className="sticky bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-30 flex min-w-0 flex-col items-stretch justify-between gap-2.5 rounded-xl border border-border bg-card/95 p-3 shadow-[0_-8px_24px_rgba(0,0,0,0.22)] backdrop-blur sm:flex-row sm:items-center sm:p-4 lg:static lg:bg-card lg:shadow-sm">
        {mixingStep === 2 && <div className="flex min-w-0 items-start gap-2 text-sm sm:items-center sm:text-xs">
          {isBatchBalanced ? (
            <span className="inline-flex items-center gap-1.5 text-emerald-500 font-bold">
              <Icon name="check_circle" size={16} />
              Balance listo para registrar
            </span>
          ) : !hasSufficientPpInSilo ? (
            <span className="inline-flex items-center gap-1.5 text-amber-500 font-bold">
              <Icon name="warning" size={16} />
              {silos.length !== 2
                ? `Silos incompletos: se requieren 2; hay ${silos.length}.`
                : `Falta PP: se requieren ${ppSiloRequiredKg.toFixed(2)} kg desde silo después de usar ${ppWipDoseRequiredKg.toFixed(2)} kg de WIP; hay ${ppSiloStockKg.toFixed(2)} kg disponibles.`}
            </span>
          ) : !ppWipBalanced ? (
            <span className="inline-flex items-center gap-1.5 text-amber-500 font-bold">
              <Icon name="qr_code_scanner" size={16} />
              Escanea {Math.max(0, ppWipDoseRequiredKg - ppScannedWipKg).toFixed(2)} kg de PP desde WIP por QR hijo FIFO.
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground font-medium">
              <Icon name="info" size={16} className="text-primary" />
              Faltan {Math.max(0, nonPpRequiredKg - totalScannedNonPpKg).toFixed(2)} kg de aditivos
            </span>
          )}
        </div>}

        <div className="grid w-full min-w-0 grid-cols-2 items-stretch gap-2 sm:flex sm:w-auto sm:flex-wrap sm:justify-end">
          {mixingStep === 1 && onCancel && (
            <Button
              type="button"
              variant="outline"
              onClick={onCancel}
              disabled={mutation.isPending}
              className="min-h-12 min-w-0 w-full px-2 text-sm font-bold border-border sm:w-auto sm:px-4"
            >
              Cancelar
            </Button>
          )}

          {mixingStep === 1 ? (
            <Button
              type="button"
              onClick={() => {
                if (!formulaId) {
                  toast.error('Selecciona una fórmula para continuar.');
                  return;
                }
                if (formulaColorOptions.length > 0 && !selectedColor) {
                  toast.error('Confirma el color de producción para continuar.');
                  return;
                }
                setMixingStep(2);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              disabled={!formulaId || (formulaColorOptions.length > 0 && !selectedColor)}
              className="col-span-2 min-h-12 min-w-0 w-full gap-2 px-3 text-base font-bold shadow-sm sm:col-span-1 sm:w-auto sm:px-6"
            >
              Continuar a insumos <Icon name="arrow_forward" size={19} />
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={() => pauseMixDraft(false)} className="min-h-12 min-w-0 w-full gap-1.5 whitespace-normal px-2 text-sm font-bold leading-tight sm:w-auto sm:gap-2 sm:px-4">
                <Icon name="pause" size={17} /> <span>Pausar</span>
              </Button>
              {inputs.length > 0 && (
                <Button type="button" variant="outline" onClick={() => pauseMixDraft(true)} className="min-h-12 min-w-0 w-full gap-1.5 whitespace-normal border-amber-500/40 px-2 text-sm font-bold leading-tight text-amber-800 hover:bg-amber-500/10 dark:text-amber-200 sm:w-auto sm:gap-2 sm:px-4">
                  <Icon name="inventory_2" size={17} /> <span className="break-words">Pausar + descontar</span>
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                aria-label="Volver a la configuración de mezcla"
                onClick={() => {
                  setMixingStep(1);
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="min-h-12 min-w-0 w-full gap-1.5 whitespace-normal px-2 text-sm font-bold sm:w-auto sm:gap-2 sm:px-4"
              >
                <Icon name="arrow_back" size={17} /> <span className="min-[420px]:hidden">Volver</span><span className="hidden min-[420px]:inline">Configuración</span>
              </Button>
              <Button
                type="submit"
                disabled={mutation.isPending || isValidatingContainerQr || loadingFormulas || loadingDetails || formulaDetailsError || !formulaId || (formulaColorOptions.length > 0 && !selectedColor) || !selectedExtruderId || availableExtruders.length === 0 || !hasLinkedActivePti || !hasFormulaIngredients || !isBatchBalanced || (nonPpRequiredKg > 0 && inputs.length === 0) || containerQrCodes.length !== containerCount || containerQrCodes.some((code) => !String(code || '').trim())}
                className="col-span-2 min-h-12 min-w-0 w-full gap-2 px-3 text-sm font-bold shadow-sm bg-primary text-primary-foreground hover:bg-primary/90 sm:col-span-1 sm:w-auto sm:px-6 lg:flex-1"
              >
                {mutation.isPending ? (
                  <><Icon name="progress_activity" size={18} className="animate-spin" /> Registrando…</>
                ) : (
                  <><Icon name="blender" size={18} /><span className="sm:hidden">Registrar mezcla · {containerCount} cont.</span><span className="hidden sm:inline">Registrar y encolar mezcla ({containerCount} cont.)</span></>
                )}
              </Button>
            </>
          )}
        </div>
      </div>
      </form>

      {/* 2. Modal de Escaneo Exclusivo de QR Hijo (-SN) */}
      {isScanModalOpen && (
        <div 
          onClick={() => setIsScanModalOpen(false)}
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-200"
        >
          <div 
            onClick={(e) => e.stopPropagation()}
            className="bg-card border border-border rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden flex flex-col space-y-4 p-5 sm:p-6"
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-primary/10 text-primary rounded-lg">
                  <Icon name="qr_code_scanner" size={20} />
                </div>
                <div>
                  <h3 className="font-bold text-base text-foreground uppercase tracking-wide">
                    Escanear Insumo (QR Hijo)
                  </h3>
                  <p className="text-xs text-muted-foreground font-medium">
                    {targetMaterialForScan
                      ? `Dosificando para: ${targetMaterialForScan.name} (Faltan ${targetMaterialForScan.pending.toFixed(2)} kg)`
                      : 'Escaneo de saco/tarima con código QR Hijo (-SN)'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsScanModalOpen(false)}
                className="text-muted-foreground hover:text-foreground p-1 rounded-lg"
              >
                <Icon name="close" size={20} />
              </button>
            </div>

            {/* Guía operativa: la lista viene ordenada FIFO por el backend. */}
            <div className="rounded-xl border border-primary/25 bg-primary/5 p-3.5 space-y-2">
              <div className="flex items-start gap-2.5">
                <Icon name="info" size={18} className="text-primary mt-0.5 shrink-0" />
                <div className="text-xs text-foreground/90 leading-relaxed">
                  <strong className="block text-sm">Escanea en el orden indicado</strong>
                  El orden de la lista ya respeta FIFO: usa primero el QR marcado como SIGUE. Los materiales surtidos por ODC aparecen identificados.
                </div>
              </div>
              {targetMaterialForScan?.suggested_fifo_qr && (
                <div className="rounded-lg bg-card border border-border px-3 py-2.5">
                  <div className="text-[10px] uppercase tracking-wider font-bold text-muted-foreground">Siguiente material por escanear</div>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-mono text-xs font-bold text-foreground">{targetMaterialForScan.suggested_fifo_qr}</span>
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      {targetMaterialForScan.fifo_qrs?.[0]?.source_type === 'ODC'
                        ? `ODC${targetMaterialForScan.fifo_qrs[0]?.source_order_number ? ` · ${targetMaterialForScan.fifo_qrs[0].source_order_number}` : ''}`
                        : 'WIP actual'}
                    </Badge>
                  </div>
                </div>
              )}
            </div>

            {/* Alerta si el saco no cubre la totalidad faltante */}
            {targetMaterialForScan?.suggested_fifo_amount && targetMaterialForScan.suggested_fifo_amount < targetMaterialForScan.pending && !recognizedChildQr && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs flex flex-col gap-1.5 animate-in fade-in duration-150">
                <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200 font-bold">
                  <Icon name="warning" size={16} className="text-amber-600 shrink-0" />
                  <span>Capacidad insuficiente en un solo saco:</span>
                </div>
                <p className="text-foreground/80 text-[11px] leading-relaxed">
                  El próximo saco FIFO ({targetMaterialForScan.suggested_fifo_amount} kg) <strong>no cubre los {targetMaterialForScan.pending.toFixed(2)} kg faltantes</strong>. Al registrarlo, el sistema señalará automáticamente el siguiente saco en orden FIFO.
                </p>
              </div>
            )}

            {/* Secuencia guiada: solo lectura para evitar que se salte el FIFO. */}
            {targetMaterialForScan?.fifo_qrs && targetMaterialForScan.fifo_qrs.length > 0 && !recognizedChildQr && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-bold text-muted-foreground uppercase tracking-wider">
                  <span>Orden de consumo ({targetMaterialForScan.fifo_qrs.length} QR disponibles)</span>
                </div>
                <div className="max-h-32 overflow-y-auto space-y-1 rounded-xl border border-border/60 bg-muted/20 p-1.5">
                  {targetMaterialForScan.fifo_qrs.map((sack: any, sIdx: number) => {
                    const isCurrent = sIdx === 0;
                    return (
                      <div
                        key={sack.qr_code || sIdx}
                        className={`flex items-center justify-between gap-2 p-2 rounded-lg text-xs ${
                          isCurrent
                            ? 'bg-primary/10 border border-primary/30 font-bold text-foreground'
                            : 'text-muted-foreground'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <Badge
                            variant={isCurrent ? 'default' : 'outline'}
                            className="text-[9px] font-mono h-5 px-1.5 shrink-0"
                          >
                            {isCurrent ? 'SIGUE' : `#${sIdx + 1}`}
                          </Badge>
                          <span className="font-mono text-xs truncate">{sack.qr_code}</span>
                          <span className="font-bold text-foreground shrink-0">({sack.amount} kg)</span>
                        </div>
                        <Badge variant="outline" className="shrink-0 text-[9px]">
                          {sack.source_type === 'ODC'
                            ? `ODC${sack.source_order_number ? ` · ${sack.source_order_number}` : ''}`
                            : 'WIP'}
                        </Badge>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Input para escanear QR */}
            <div className="space-y-1.5">
              <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                Código QR Hijo *
              </label>
              <div className="flex gap-2">
                <Button
                  type="button"
                  onClick={() => setIsMixingCameraOpen(true)}
                  className="!h-11 px-3.5 font-bold bg-secondary text-secondary-foreground hover:bg-secondary/80 gap-1.5 border-2 border-border shrink-0"
                  title="Abrir cámara del dispositivo para escanear QR Hijo"
                >
                  <Icon name="photo_camera" size={18} className="text-primary" />
                  <span>Escanear</span>
                </Button>
                <div className="relative flex-1">
                  <Icon name="qr_code_2" size={18} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                  <Input
                    autoFocus
                    value={scannedQrInput}
                    onChange={(e) => {
                      setScannedQrInput(e.target.value.toUpperCase());
                      setScanError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleValidateChildQr();
                      }
                    }}
                    placeholder="Ej. QR-LOT-PPA-...-SN1"
                    className="!h-11 !pl-11 font-mono uppercase font-bold text-sm bg-background border-border"
                  />
                </div>
                <Button
                  type="button"
                  onClick={() => handleValidateChildQr()}
                  disabled={isValidatingQr || !scannedQrInput.trim()}
                  className="!h-11 px-4 font-bold bg-primary text-primary-foreground gap-1.5"
                >
                  {isValidatingQr ? (
                    <Icon name="progress_activity" size={18} className="animate-spin" />
                  ) : (
                    <Icon name="search" size={18} />
                  )}
                  <span>Verificar</span>
                </Button>

              </div>
            </div>

            {/* Error si no es QR Hijo o no existe */}
            {scanError && (
              <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/30 text-destructive text-xs space-y-2">
                <div className="flex items-start gap-2">
                  <Icon name="error" size={16} className="shrink-0 mt-0.5" />
                  <span className="font-medium">{scanError}</span>
                </div>
                {targetMaterialForScan?.suggested_fifo_qr && (
                  <div className="pt-2 border-t border-destructive/20 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <span className="text-foreground text-[11px] font-semibold">
                      Siguiente saco activo según FIFO: <strong>{targetMaterialForScan.suggested_fifo_qr}</strong> {targetMaterialForScan.suggested_fifo_amount ? `(${targetMaterialForScan.suggested_fifo_amount} kg)` : ''}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        if (targetMaterialForScan.suggested_fifo_qr) {
                          setScannedQrInput(targetMaterialForScan.suggested_fifo_qr);
                          handleValidateChildQr(targetMaterialForScan.suggested_fifo_qr);
                        }
                      }}
                      className="h-7 px-2.5 text-xs font-bold border-destructive/40 hover:bg-destructive/15 text-foreground shrink-0 shadow-xs"
                    >
                      Cargar siguiente FIFO
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* Información del QR Hijo Reconocido y Prellenado de Cantidad */}
            {recognizedChildQr && (
              <div className="p-4 rounded-xl bg-muted/40 border border-border space-y-3.5 animate-in fade-in duration-150">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase text-foreground flex items-center gap-1.5">
                    <Icon name="check_circle" size={16} className="text-emerald-500" />
                    QR Hijo Validado con Éxito
                  </span>
                  <Badge variant="success" className="font-mono text-xs font-bold">
                    {recognizedChildQr.available_amount} KG EN WIP
                  </Badge>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="p-2.5 rounded bg-background border border-border">
                    <span className="text-[10px] uppercase font-bold text-muted-foreground block">Material</span>
                    <span className="font-bold text-foreground block">{recognizedChildQr.material_name}</span>
                    <span className="font-mono text-[10px] text-muted-foreground">{recognizedChildQr.material_code}</span>
                  </div>
                  <div className="p-2.5 rounded bg-background border border-border">
                    <span className="text-[10px] uppercase font-bold text-muted-foreground block">Existencia en Saco</span>
                    <span className="font-mono text-sm font-black text-emerald-600 dark:text-emerald-400">
                      {recognizedChildQr.available_amount} kg
                    </span>
                  </div>
                </div>

                {/* Prellenado y Edición de Cantidad */}
                <div className="space-y-1.5">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center justify-between">
                    <span>Cantidad a Verter en Mezcla (Kg) *</span>
                    <span className="text-[10px] font-semibold text-primary">Editable / Parcializable</span>
                  </label>
                  <div className="relative">
                    <Input
                      type="number"
                      step="0.01"
                      min="0.1"
                      max={recognizedChildQr.available_amount}
                      value={customDoseQty}
                      onChange={(e) => setCustomDoseQty(e.target.value === '' ? '' : parseFloat(e.target.value))}
                      placeholder="0.00"
                      className="!h-11 font-mono font-bold text-base bg-background text-right border-border"
                    />
                  </div>

                  {/* Botones de selección rápida de cantidad */}
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setCustomDoseQty(recognizedChildQr.available_amount)}
                      className="text-[11px] font-bold text-muted-foreground hover:text-primary underline"
                    >
                      Verter todo ({recognizedChildQr.available_amount} kg)
                    </button>
                    {targetMaterialForScan && targetMaterialForScan.pending > 0 && targetMaterialForScan.pending < recognizedChildQr.available_amount && (
                      <button
                        type="button"
                        onClick={() => setCustomDoseQty(Number(targetMaterialForScan.pending.toFixed(2)))}
                        className="text-[11px] font-bold text-muted-foreground hover:text-primary underline ml-2"
                      >
                        Verter restante de receta ({targetMaterialForScan.pending.toFixed(2)} kg)
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Botones de acción del Modal */}
            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-border">
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsScanModalOpen(false)}
                className="font-bold border-border"
              >
                Cancelar
              </Button>
              <Button
                type="button"
                onClick={handleConfirmDose}
                disabled={!recognizedChildQr || Number(customDoseQty) <= 0}
                className="font-bold bg-primary text-primary-foreground gap-1.5"
              >
                <Icon name="add" size={18} />
                <span>Confirmar Dosificación</span>
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Visor de Cámara Industrial para Escanear QR Hijo */}
      {isMixingCameraOpen && (
        <CameraScanner
          title={containerScanIndex !== null ? `QR virgen para contenedor ${containerScanIndex + 1}` : targetMaterialForScan ? `Escanear: ${targetMaterialForScan.name}` : 'Escanear QR Hijo (-SN)'}
          subtitle={containerScanIndex !== null ? 'Escanea una etiqueta disponible del lote de Extrusión.' : targetMaterialForScan?.suggested_fifo_qr ? `Prioridad FIFO: ${targetMaterialForScan.suggested_fifo_qr}` : undefined}
          expectedCode={containerScanIndex !== null ? undefined : targetMaterialForScan?.suggested_fifo_qr || undefined}
          onScan={(code: string) => {
            const scannedValue = (code || '').trim();
            // AGY envelope contents are case-sensitive. Only normalize raw
            // human-readable batch codes to uppercase.
            const clean = /^AGY:/i.test(scannedValue)
              ? `AGY:${scannedValue.slice(4)}`
              : scannedValue.toUpperCase();
            setIsMixingCameraOpen(false);
            if (containerScanIndex !== null) {
              const isDuplicate = containerQrCodes.some((qr, index) => {
                if (index === containerScanIndex) return false;
                const existing = qr.trim();
                return /^AGY:/i.test(existing) || /^AGY:/i.test(clean)
                  ? existing === clean
                  : existing.toUpperCase() === clean.toUpperCase();
              });
              if (isDuplicate) {
                toast.error('Ese QR ya está asignado a otro contenedor de esta mezcla. Escanea uno distinto.');
                setContainerScanIndex(null);
                return;
              }
              const targetContainerIndex = containerScanIndex;
              setContainerScanIndex(null);
              void validateAndSelectContainerQr(clean, targetContainerIndex);
              return;
            }
            setScannedQrInput(clean);
            handleValidateChildQr(clean);
          }}
          onClose={() => { setIsMixingCameraOpen(false); setContainerScanIndex(null); }}
        />
      )}

      {/* Modal para Crear Orden de Consumo (ODC) hacia Almacén con Insumos Precargados y Editables */}
      <CreateConsumptionOrderModal
        isOpen={isOdcModalOpen}
        onClose={() => setIsOdcModalOpen(false)}
        initialItems={odcInitialItems}
        initialAreaCode="EXTRUSION"
        initialNotes={odcInitialNotes}
        initialOrderMode="SUELTO"
        formulaName={selectedFormula?.name ? `${selectedFormula.name}${selectedFormula.code ? ` (${selectedFormula.code})` : ''}` : undefined}
        onOrderCreated={() => {
          refetchFormulaDetails();
          toast.success('Orden de Consumo generada hacia Almacén. Al ser surtida, el inventario WIP se actualizará automáticamente.');
        }}
      />

      {/* Modal de Impresión y Descarga de Etiquetas QR de Contenedores Generados */}
      <MixContainersPrintModal
        isOpen={isPrintModalOpen}
        onClose={() => {
          setIsPrintModalOpen(false);
          setMixResultModalData(null);
          if (onSuccess) onSuccess();
        }}
        mixData={mixResultModalData}
        autoPrint={true}
        onNavigateToBoard={() => {
          setIsPrintModalOpen(false);
          setMixResultModalData(null);
          if (onSuccess) onSuccess();
          navigate('/extrusion/board');
        }}
      />

      {isAdminApprovalOpen && import.meta.env.DEV && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-4" role="presentation">
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="mix-admin-approval-title"
            onSubmit={confirmAdminApproval}
            className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-card p-5 shadow-2xl"
          >
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-primary">Confirmación temporal de prueba</p>
              <h2 id="mix-admin-approval-title" className="mt-1 text-xl font-bold text-foreground">Autorizar preparación de mezcla</h2>
              <p className="mt-2 text-sm text-muted-foreground">Un usuario Admin o Superadmin debe confirmar esta operación con sus propias credenciales. La contraseña no se guarda.</p>
            </div>
            <label className="block space-y-1.5 text-sm font-semibold text-foreground">
              Usuario o número de nómina de Admin/Superadmin
              <input autoFocus autoComplete="username" required minLength={3} maxLength={150} value={approvalIdentifier} onChange={(event) => setApprovalIdentifier(event.target.value)} className="w-full rounded-lg border border-border bg-background px-3 py-2.5 text-base" />
            </label>
            <label className="block space-y-1.5 text-sm font-semibold text-foreground">
              Contraseña
              <input type="password" autoComplete="current-password" required minLength={8} maxLength={100} value={approvalPassword} onChange={(event) => setApprovalPassword(event.target.value)} className="w-full rounded-lg border border-border bg-background px-3 py-2.5 text-base" />
            </label>
            {approvalError && <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{approvalError}</p>}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" disabled={isApprovingMix} onClick={() => { setIsAdminApprovalOpen(false); setPendingMixPayload(null); setApprovalPassword(''); setApprovalError(''); }}>Cancelar</Button>
              <Button type="submit" disabled={isApprovingMix || !approvalIdentifier.trim() || !approvalPassword}>
                {isApprovingMix ? 'Validando…' : 'Autorizar y preparar mezcla'}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
