import axiosClient from '../../../api/axiosClient';

export type PlantSyncTab = 'pti-rack' | 'extruder-run' | 'loom-creel' | 'viajero-roll';

export interface PlantSyncCatalogs {
  allowed_tabs: PlantSyncTab[];
  extruders: Array<{ id: number; code: string; name: string; status: string }>;
  formulas: Array<{ id: number; code: string; name: string; color?: string | null }>;
  pti_products: Array<{
    id: number;
    code: string;
    name: string;
    color?: string | null;
    denier?: number | null;
    tape_width_mm?: number | null;
    net_unit_weight_kg?: number | null;
    formula_id?: number | null;
    extrusion_machine_id?: number | null;
  }>;
  empty_racks: Array<{
    id: number;
    rack_code: string;
    qr_code: string;
    max_capacity: number;
    container_type: string;
    location_name?: string | null;
  }>;
  subareas: Array<{ id: number; code: string; name: string; area_id: number }>;
  looms: Array<{
    id: number;
    code: string;
    name: string;
    status: string;
    subarea_id?: number | null;
    current_bom_id?: number | null;
  }>;
  boms: Array<{
    id: number;
    code: string;
    name: string;
    product_kind?: string | null;
    fabric_width_cm?: number | null;
    ounces_yd2?: number | null;
    grammage_g_per_m?: number | null;
    subarea_id?: number | null;
  }>;
}

export const plantSyncApi = {
  async getCatalogs(): Promise<PlantSyncCatalogs> {
    const res = await axiosClient.get('/plant-sync/catalogs');
    return res.data?.data ?? res.data;
  },

  async syncPtiRack(payload: Record<string, unknown>) {
    const res = await axiosClient.post('/plant-sync/pti-rack', payload);
    return res.data;
  },

  async syncExtruderRun(payload: Record<string, unknown>) {
    const res = await axiosClient.post('/plant-sync/extruder-run', payload);
    return res.data;
  },

  async syncLoomCreel(payload: Record<string, unknown>) {
    const res = await axiosClient.post('/plant-sync/loom-creel', payload);
    return res.data;
  },

  async syncViajeroRoll(payload: Record<string, unknown>) {
    const res = await axiosClient.post('/plant-sync/viajero-roll', payload);
    return res.data;
  },
};
