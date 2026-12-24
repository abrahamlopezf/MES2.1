import axiosClient from './axiosClient';

export type CutPartSpec = {
  id: number;
  code: string;
  name: string;
  part_category: string;
  is_universal: boolean;
  required_material_route: string;
  width_cm: number | null;
  length_cm: number | null;
  tolerance_cm: number | null;
  default_bundle_size: number;
  notes: string | null;
  is_active: boolean;
};

export type BigBagModelPart = {
  id?: number;
  cut_part_spec_id: number;
  quantity_per_bag: number;
  is_optional?: boolean;
  notes?: string | null;
  part_spec?: CutPartSpec | null;
};

export type BigBagModel = {
  id: number;
  code: string;
  name: string;
  capacity_kg: number | null;
  dimensions_label: string | null;
  customer_name: string | null;
  notes: string | null;
  is_active: boolean;
  parts: BigBagModelPart[];
};

export type CorteWipRoll = {
  id: number;
  roll_code: string;
  qr_code: string;
  product_name: string | null;
  output_pti_code: string | null;
  bom?: { code: string; name: string } | null;
  loom?: { code: string; name: string } | null;
  meters: number;
  weight_kg: number;
  current_stage: string;
  source_origin: string;
  next_allowed_stage: string;
  received_at?: string;
};

export type CorteBundle = {
  id: number;
  bundle_code: string;
  qr_code: string;
  pieces_count: number;
  meters_consumed: number;
  weight_kg: number | null;
  scrap_weight_kg: number;
  roll_remnant_meters: number | null;
  status: string;
  shift_number: number | null;
  notes: string | null;
  created_at: string;
  is_universal_stock: boolean;
  part_spec?: { id: number; code: string; name: string; part_category: string } | null;
  bigbag_model?: { id: number; code: string; name: string } | null;
  source_roll?: { id: number; roll_code: string; qr_code: string } | null;
  operator: string;
};

export const corteApi = {
  getWip: async (): Promise<CorteWipRoll[]> =>
    (await axiosClient.get('/corte/wip')).data?.data ?? [],

  directPickupScan: async (qr_code: string) =>
    (await axiosClient.post('/corte/direct-pickup-scan', { qr_code })).data?.data,

  listCutParts: async (includeInactive = false): Promise<CutPartSpec[]> =>
    (await axiosClient.get('/corte/catalogs/parts', { params: { include_inactive: includeInactive } })).data?.data ?? [],

  createCutPart: async (payload: Partial<CutPartSpec>) =>
    (await axiosClient.post('/corte/catalogs/parts', payload)).data?.data,

  updateCutPart: async (id: number, payload: Partial<CutPartSpec>) =>
    (await axiosClient.put(`/corte/catalogs/parts/${id}`, payload)).data?.data,

  listBigBagModels: async (includeInactive = false): Promise<BigBagModel[]> =>
    (await axiosClient.get('/corte/catalogs/bigbag-models', { params: { include_inactive: includeInactive } })).data?.data ?? [],

  createBigBagModel: async (payload: Partial<BigBagModel>) =>
    (await axiosClient.post('/corte/catalogs/bigbag-models', payload)).data?.data,

  updateBigBagModel: async (id: number, payload: Partial<BigBagModel>) =>
    (await axiosClient.put(`/corte/catalogs/bigbag-models/${id}`, payload)).data?.data,

  listBundles: async (): Promise<CorteBundle[]> =>
    (await axiosClient.get('/corte/bundles')).data?.data ?? [],

  createBundle: async (payload: {
    source_roll_id: number;
    cut_part_spec_id: number;
    bigbag_model_id: number | null;
    virgin_qr_code: string;
    pieces_count: number;
    meters_consumed: number;
    weight_kg?: number | null;
    scrap_weight_kg?: number;
    keep_roll_remnant?: boolean;
    notes?: string;
  }) => (await axiosClient.post('/corte/bundles', payload)).data?.data,

  getScrapSummary: async () =>
    (await axiosClient.get('/corte/scrap-summary')).data?.data,

  weighScrapLog: async (id: number, payload: { scrap_weight_kg: number; reason?: string; notes?: string }) =>
    (await axiosClient.patch(`/corte/wip/scrap-logs/${id}/weigh`, payload)).data?.data,
};
