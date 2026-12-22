import axiosClient from '../../../api/axiosClient';
import {
  MachineQueueGroup,
  PtiRack,
  Formula,
  SwitchQueuePriorityPayload,
  EnqueueMixPayload,
  TransferMixContainerPayload,
  ScanRackPtiPayload,
  ScanRackPtiResponse,
  ExtruderQueue
} from '../types/extrusion.types';

export const extrusionApi = {
  getExtruderQueues: async (): Promise<MachineQueueGroup[]> => {
    const response = await axiosClient.get('/extrusion/queue');
    return response.data.data;
  },

  switchQueuePriority: async (payload: SwitchQueuePriorityPayload): Promise<any> => {
    const response = await axiosClient.post('/extrusion/queue/switch', payload);
    return response.data;
  },

  enqueueMix: async (payload: EnqueueMixPayload): Promise<ExtruderQueue> => {
    const response = await axiosClient.post('/extrusion/queue/enqueue', payload);
    return response.data.data;
  },

  transferMixContainer: async (payload: TransferMixContainerPayload): Promise<any> => {
    const response = await axiosClient.post('/extrusion/queue/transfer-container', payload);
    return response.data.data;
  },

  getPtiRacks: async (): Promise<PtiRack[]> => {
    const response = await axiosClient.get('/extrusion/racks');
    return response.data.data;
  },

  createPtiRack: async (payload: { virgin_qr_code: string; max_capacity?: number }): Promise<PtiRack> => {
    const response = await axiosClient.post('/extrusion/racks', payload);
    return response.data.data;
  },

  scanRackPti: async (payload: ScanRackPtiPayload): Promise<ScanRackPtiResponse> => {
    const response = await axiosClient.post('/extrusion/rack/scan', payload);
    return response.data.data;
  },

  getFloorFormulas: async (params?: { is_active?: boolean | string }): Promise<Formula[]> => {
    const response = await axiosClient.get('/extrusion/floor-formulas', { params });
    return response.data.data;
  },

  createFormula: async (payload: {
    code: string;
    name: string;
    description?: string;
    batch_size_kg: number;
    expected_yield_pieces: number;
    expected_yield_kg: number;
    cost_index?: number;
    extruder_assignment_mode: 'DYNAMIC' | 'FIXED';
    allowed_extruders?: number[];
  }): Promise<Formula> => {
    const response = await axiosClient.post('/extrusion/floor-formulas', payload);
    return response.data.data;
  },

  getMassBalance: async (mixtureQr: string): Promise<any> => {
    const response = await axiosClient.get(`/extrusion/mass-balance/${encodeURIComponent(mixtureQr)}`);
    return response.data.data;
  },

  getExtrusionWip: async (): Promise<any> => {
    const response = await axiosClient.get('/extrusion/wip/inventory');
    return response.data.data;
  },

  scrapWipMixture: async (preparationId: number): Promise<any> => {
    const response = await axiosClient.post(`/extrusion/wip/mixtures/${preparationId}/scrap`);
    return response.data.data;
  },

  getScrapLogs: async (params?: Record<string, string | number | boolean>): Promise<any[]> => {
    const response = await axiosClient.get('/extrusion/scrap-logs', { params });
    return response.data.data;
  },

  getShiftActivity: async (params: { shift_date: string; shift_code: string; shift_session_id?: number }): Promise<any> => {
    const response = await axiosClient.get('/extrusion/shifts/activity', { params });
    return response.data.data;
  },

  getShiftReport: async (params: { from_date: string; to_date: string }): Promise<any> => {
    const response = await axiosClient.get('/extrusion/shifts/report', { params });
    return response.data.data;
  },

  getActiveShiftSession: async (): Promise<any | null> => (await axiosClient.post('/extrusion/shifts/session/entry', {})).data.data,
  getCurrentShiftSession: async (): Promise<any | null> => (await axiosClient.get('/extrusion/shifts/session/active')).data.data,
  getShiftSchedule: async (): Promise<any> => (await axiosClient.get('/extrusion/shifts/schedule')).data.data,
  updateShiftSchedule: async (payload: { shifts: Array<{ code: string; label: string; start_time: string; end_time: string }>; operating_days: number[] }): Promise<any> => (await axiosClient.put('/extrusion/shifts/schedule', payload)).data.data,
  openShiftSession: async (payload: { shift_date: string; shift_code: string; confirm_carryover?: boolean; confirm_active_mixture?: boolean }): Promise<any> => (await axiosClient.post('/extrusion/shifts/session/open', payload)).data.data,
  closeShiftSession: async (payload: { id: number }): Promise<any> => (await axiosClient.post(`/extrusion/shifts/session/${payload.id}/close`, {})).data.data,

  closeShift: async (payload: {
    extruder_id: number;
    shift_date: string;
    shift_code: string;
    actual_scrap_weight_kg?: number;
    actual_pti_weight_kg?: number;
    grouped_weighings?: Array<{ category: string; color?: string | null; source_lote_id?: number | null; actual_weight_kg: number }>;
    notes?: string;
  }): Promise<any> => {
    const response = await axiosClient.post('/extrusion/shifts/close', payload);
    return response.data.data;
  },

  adjustProductionEntry: async (id: number, payload: { pieces: number; net_weight_kg: number; correction_reason: string }): Promise<any> => {
    const response = await axiosClient.patch(`/extrusion/production/${id}`, payload);
    return response.data.data;
  },

  registerScrap: async (payload: {
    extruder_id: number;
    mixture_qr_id?: string;
    scrap_weight_kg: number;
    actual_weight_kg?: number;
    estimated_weight_kg?: number;
    reason: string;
    category?: string;
    shift_code?: string;
    notes?: string;
  }): Promise<any> => {
    const response = await axiosClient.post('/extrusion/scrap', payload);
    return response.data.data;
  },

  updatePtiRackPrice: async (rackId: number, payload: { unit_price?: number }): Promise<PtiRack> => {
    const response = await axiosClient.put(`/extrusion/racks/${rackId}/price`, payload);
    return response.data.data;
  },

  weighPtiRack: async (rackId: number, payload: { gross_weight_kg: number; rack_tare_weight_kg: number }): Promise<{
    rack_id: number;
    rack_code: string;
    quantity_spools: number;
    gross_weight_kg: number;
    rack_tare_weight_kg: number;
    material_net_weight_kg: number;
    weight_source: 'BASCULA';
    standard_net_weight_kg: number | null;
    measured_variance_kg: number | null;
    weighed_at: string;
  }> => {
    const response = await axiosClient.patch(`/extrusion/racks/${rackId}/weigh`, payload);
    return response.data.data;
  },

  getExtrusionValuation: async (costIndex?: number): Promise<any> => {
    const response = await axiosClient.get('/extrusion/valuation', {
      params: costIndex !== undefined ? { cost_index: costIndex } : {}
    });
    return response.data.data;
  },

  splitMixtureContainers: async (payload: {
    parent_mixture_qr: string;
    containers: { container_number?: number; weight_kg?: number }[];
    notes?: string;
  }): Promise<any> => {
    const response = await axiosClient.post('/extrusion/mix/split-containers', payload);
    return response.data.data;
  },

  recordMixtureTransition: async (payload: {
    extruder_id: number;
    from_mixture_qr?: string;
    to_mixture_qr?: string;
    transition_scrap_kg: number;
    purge_weight_kg: number;
    remnant_weight_kg?: number;
    last_pti_quantity?: number;
    first_pti_quantity?: number;
    reason?: string;
    notes?: string;
  }): Promise<any> => {
    const response = await axiosClient.post('/extrusion/mixture-transition', payload);
    return response.data.data;
  },

  // Fórmulas & Índice de Multiplicación
  updateFormula: async (id: number, payload: {
    name?: string;
    description?: string;
    cost_index?: number;
    batch_size_kg?: number;
    expected_yield_pieces?: number;
    expected_yield_kg?: number;
    is_active?: boolean;
  }): Promise<Formula> => {
    const response = await axiosClient.put(`/extrusion/floor-formulas/${id}`, payload);
    return response.data.data;
  },

  // Catálogo de PTI (Carretes / Bobinas Salientes)
  getPtiProducts: async (params?: { is_active?: boolean | string; formula_id?: number; search?: string }): Promise<any[]> => {
    const response = await axiosClient.get('/extrusion/pti-products', { params });
    return response.data.data;
  },

  getPtiProductById: async (id: number): Promise<any> => {
    const response = await axiosClient.get(`/extrusion/pti-products/${id}`);
    return response.data.data;
  },

  createPtiProduct: async (payload: any): Promise<any> => {
    const response = await axiosClient.post('/extrusion/pti-products', payload);
    return response.data.data;
  },

  updatePtiProduct: async (id: number, payload: any): Promise<any> => {
    const response = await axiosClient.put(`/extrusion/pti-products/${id}`, payload);
    return response.data.data;
  },

  deletePtiProduct: async (id: number): Promise<any> => {
    const response = await axiosClient.delete(`/extrusion/pti-products/${id}`);
    return response.data;
  }
};
