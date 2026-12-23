import { useCallback, useEffect, useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { ReceptionWorkspace } from './ReceptionWorkspace';
import { createWorkflow } from '../../core/runtime/WorkflowEngine/createWorkflow';
import { ReceptionWorkflow as ReceptionFSM } from './ReceptionWorkflow';
import { toReceptionApiPayload } from './commands';
import { EventBus } from '../../core/platform/EventBus/EventBus';
import { MES_EVENTS } from '../../core/platform/EventBus/DomainEvents';
import { apiClient } from '../../core/api/apiClient';
import { useAuthStore } from '../../store/authStore';
import { ShieldAlert } from '@/design-system/components/Icon/googleIconCompat';

/**
 * ReceptionProvider (Runtime Integration)
 * Este HOC es el verdadero "Runtime" para este módulo.
 * Conecta la Máquina de Estados, el Frontend, los Comandos y el Backend.
 */
export const ReceptionProvider = () => {
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const roleCode = (typeof user?.role === 'string' ? user.role : (user?.role?.code || user?.role?.name))?.toUpperCase() || '';
  const isAdminAlm = ['ADMIN_ALM', 'ADMIN_ALMACEN', 'SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(roleCode);

  // 1. Instanciar la Máquina de Estados (aislada de React)
  const workflow = useMemo(() => createWorkflow(ReceptionFSM), []);
  
  const [workflowState, setWorkflowState] = useState(workflow.getState());
  const [receptionData, setReceptionData] = useState(null);
  const [commandError, setCommandError] = useState(null);


  // 2. Suscribirse a cambios de estado de la FSM
  useEffect(() => {
    const unsubscribe = workflow.subscribe((newState) => {
      setWorkflowState(newState);
    });
    return unsubscribe;
  }, [workflow]);

  // 3. Manejar despacho de transiciones locales (cancelar, restart)
  const handleDispatch = (action) => {
    if (action === 'CANCEL' || action === 'RESTART') setCommandError(null);
    try {
      workflow.dispatch(action);
    } catch (err) {
      console.warn(`[ReceptionProvider] Transición inválida: ${action}`);
    }
  };

  // 4. Manejar "Commands" (Negocio)
  const handleCommand = useCallback(async (command) => {
    if (command.type === 'RESOLVE_QR_COMMAND') {
      setCommandError(null);
      const { qrCode } = command.payload;
      const start = performance.now();
      try {
        let cleanQrCode = String(qrCode || '').trim();
        try {
          if (cleanQrCode.includes('http')) {
            const urlObj = new URL(cleanQrCode);
            const tokenId = urlObj.searchParams.get('tokenId');
            if (tokenId) cleanQrCode = String(tokenId).trim();
          }
        } catch {
          cleanQrCode = String(qrCode || '').trim();
        }

        const response = await apiClient.get(`/qr/lookup/${encodeURIComponent(cleanQrCode)}`);
        const responseData = response.data || response;
        const resultData = responseData.data || responseData;
        const qrData = resultData.qr || resultData; 
        
        // Si el QR ya tiene estado de uso (diferente a GENERATED, UNASSIGNED o ASSIGNED), enviamos al historial
        if (qrData.status && !['GENERATED', 'UNASSIGNED', 'ASSIGNED'].includes(qrData.status)) {
          EventBus.emit('SLA_OK', { metric: 'QR_RESOLUTION', duration: performance.now() - start });
          navigate(`/traceability/genealogy?tokenId=${qrCode}`);
          return;
        }
        
        setReceptionData({
          qrCode: qrData.qr_code || qrCode,
          materialId: qrData.material_id, // Puede venir nulo si es virgen
          materialName: qrData.material_name || '',
          provider: qrData.provider || '',
          lote: qrData.lote,
          activatedAt: qrData.activated_at || qrData.created_at
        });

        // Registrar SLA
        const duration = performance.now() - start;
        if (duration < 300) {
          EventBus.emit('SLA_OK', { metric: 'QR_RESOLUTION', duration });
        } else {
          EventBus.emit('SLA_FAILED', { metric: 'QR_RESOLUTION', duration });
        }

        workflow.dispatch('VALIDATE_OK');
      } catch (err) {
        console.error('Error resolviendo QR:', err);
        setCommandError(err?.response?.status && err.response.status < 500
          ? err.response.data?.message || 'No se pudo validar el código QR.'
          : 'No se pudo verificar el código QR. Comprueba la conexión y vuelve a escanearlo.');
        workflow.dispatch('INVALID');
      }
    }

    if (command.type === 'SUBMIT_RECEPTION_COMMAND') {
      setCommandError(null);
      const start = performance.now();
      try {
        const response = await apiClient.post('/reception', toReceptionApiPayload(command.payload));

        const resData = response.data || response;
        const createdCatalogs = resData.data?.created_catalogs || resData.created_catalogs || [];
        setReceptionData(prev => ({
          ...prev,
          created_catalogs: createdCatalogs
        }));

        const duration = performance.now() - start;
        if (duration < 150) {
           EventBus.emit('SLA_OK', { metric: 'TRANSITION_READY_SUCCESS', duration });
        } else {
           EventBus.emit('SLA_FAILED', { metric: 'TRANSITION_READY_SUCCESS', duration });
        }

        workflow.dispatch('DONE');
      } catch (err) {
        console.error('Error guardando recepción:', err);
        setCommandError(err?.response?.status && err.response.status < 500
          ? err.response.data?.message || 'El servidor rechazó la recepción.'
          : 'No se recibió confirmación del servidor.');
        workflow.dispatch('FAIL');
      }
    }
  }, [navigate, workflow]);

  // 4.5. Check for QR in URL (e.g. from Global Scanner)
  const [searchParams] = window.location.search ? [new URLSearchParams(window.location.search)] : [new URLSearchParams()];
  useEffect(() => {
    if (!isAdminAlm) return;

    const qrFromUrl = searchParams.get('qr');
    if (qrFromUrl && workflow.getState() === 'INITIAL') {
      // Clean up the URL so returning to INITIAL state (e.g., via Cancel) doesn't re-trigger it
      window.history.replaceState({}, '', window.location.pathname);
      
      workflow.dispatch('QR_SCANNED');
      setTimeout(() => {
        handleCommand({ type: 'RESOLVE_QR_COMMAND', payload: { qrCode: qrFromUrl } });
      }, 100);
    }
  }, [searchParams, workflow, isAdminAlm, handleCommand]);

  // 5. Simular lectura de Scanner de hardware
  useEffect(() => {
    if (!isAdminAlm) return;

    // Si estuviéramos en producción, aquí escucharíamos `ScannerAdapter.onScan`
    const onScannerData = ({ code }) => {
      if (!code) return;
      if (workflow.getState() === 'SCANNING' || workflow.getState() === 'INITIAL') {
         workflow.dispatch('QR_SCANNED');
         handleCommand({ type: 'RESOLVE_QR_COMMAND', payload: { qrCode: code } });
      }
    };
    const unsubscribe = EventBus.subscribe(MES_EVENTS.QR_SCANNED, onScannerData);
    return unsubscribe;
  }, [workflow, isAdminAlm, handleCommand]);

  // Guard de acceso por rol, después de declarar todos los Hooks.
  if (!isAdminAlm) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] p-6 text-center">
        <div className="w-16 h-16 rounded-full bg-destructive/10 flex items-center justify-center mb-4 text-destructive">
          <ShieldAlert className="w-8 h-8" />
        </div>
        <h2 className="text-xl font-bold text-foreground">Acceso Restringido</h2>
        <p className="text-muted-foreground mt-2 max-w-md text-sm">
          Los ingresos de material en almacén solo pueden ser realizados por el Administrador de Almacén (ADMIN_ALM).
        </p>
        <button
          onClick={() => navigate('/warehouse/inventory')}
          className="mt-6 px-4 py-2 bg-primary text-primary-foreground font-bold rounded-lg shadow hover:opacity-90 transition-opacity text-sm"
        >
          Ir al Inventario
        </button>
      </div>
    );
  }

  // Renderizar la Vista Pura pasando los Callbacks y el Estado
  return (
    <ReceptionWorkspace 
      workflowState={workflowState}
      onDispatch={handleDispatch}
      onCommand={handleCommand}
      data={receptionData}
      errorMessage={commandError}
      onExit={() => navigate(-1)}
    />
  );
};
