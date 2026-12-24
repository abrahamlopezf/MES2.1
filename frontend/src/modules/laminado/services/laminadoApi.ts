import axiosClient from '../../../api/axiosClient';
import { LaminadoSpecification, LaminadoWipSummary } from '../types/laminado.types';

export const laminadoApi = {
  getSpecifications: async (): Promise<LaminadoSpecification[]> => {
    const res = await axiosClient.get('/laminado/specifications');
    return res.data?.data ?? res.data ?? [];
  },

  getSpecificationById: async (id: number): Promise<LaminadoSpecification> => {
    const res = await axiosClient.get(`/laminado/specifications/${id}`);
    return res.data?.data ?? res.data;
  },

  createSpecification: async (payload: Partial<LaminadoSpecification>): Promise<LaminadoSpecification> => {
    const res = await axiosClient.post('/laminado/specifications', payload);
    return res.data?.data ?? res.data;
  },

  updateSpecification: async (id: number, payload: Partial<LaminadoSpecification>): Promise<LaminadoSpecification> => {
    const res = await axiosClient.put(`/laminado/specifications/${id}`, payload);
    return res.data?.data ?? res.data;
  },

  toggleSpecification: async (id: number): Promise<{ id: number; is_active: boolean; message: string }> => {
    const res = await axiosClient.patch(`/laminado/specifications/${id}/toggle`);
    return res.data;
  },

  getWipSummary: async (): Promise<LaminadoWipSummary> => {
    const res = await axiosClient.get('/laminado/wip-summary');
    return res.data?.data ?? res.data;
  },

  assessRollMaterials: async (payload: { roll_id: number; specification_id?: number }) => {
    const res = await axiosClient.post('/laminado/wip/assess-roll', payload);
    return res.data?.data ?? res.data;
  },

  createOdcForRoll: async (payload: {
    roll_id: number;
    specification_id: number;
    missing_materials: any[];
    additional_materials?: Array<{ material_id: number; quantity: number }>;
    notes?: string;
  }) => {
    const res = await axiosClient.post('/laminado/wip/create-odc', payload);
    return res.data;
  },

  verifyScan: async (payload: { qr_code: string }) => {
    const res = await axiosClient.post('/laminado/wip/verify-scan', payload);
    return res.data;
  },

  getCorteOrders: async () => {
    const res = await axiosClient.get('/corte/process-orders', { params: { destination_area_code: 'LAMINADO' } });
    return res.data?.data ?? res.data ?? [];
  },

  confirmCortePickup: async (orderId: number, qr_code: string) => {
    const res = await axiosClient.post('/corte/process-pickup-scan', { qr_code, destination_area_code: 'LAMINADO', order_id: orderId });
    return res.data?.data ?? res.data;
  },

  transformRoll: async (payload: {
    roll_id: number;
    specification_id: number;
    outputs?: Array<{ virgin_qr_code: string; meters_out: number; weight_out_kg: number }>;
    idempotency_key?: string;
    meters_out?: number;
    weight_out_kg?: number;
    scrap_meters?: number;
    scrap_weight_kg?: number;
    scrap_reason?: string;
    virgin_qr_code?: string;
    notes?: string;
  }) => {
    const { idempotency_key, ...body } = payload;
    const res = await axiosClient.post('/laminado/wip/transform-roll', body, {
      headers: idempotency_key ? { 'Idempotency-Key': idempotency_key } : undefined,
    });
    return res.data;
  },

  weighScrapLog: async (id: number, payload: { scrap_weight_kg: number; reason?: string; notes?: string }) => {
    const res = await axiosClient.patch(`/laminado/wip/scrap-logs/${id}/weigh`, payload);
    return res.data;
  },
};
