import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  createMaterialCategoryRequest,
  createMaterialRequest,
  deactivateMaterialCategoryRequest,
  deactivateMaterialRequest,
  getMaterialCategoriesRequest,
  getMaterialsRequest,
  updateMaterialCategoryRequest,
  updateMaterialRequest,
  getRankingsRequest,
  getMaterialFamiliesRequest,
  createMaterialFamilyRequest,
  updateMaterialFamilyRequest,
  getMaterialCodesRequest,
  createMaterialCodeRequest,
  updateMaterialCodeRequest,
  getMaterialTypesRequest,
  createMaterialTypeRequest,
  updateMaterialTypeRequest,
  getMaterialBrandsRequest,
  createMaterialBrandRequest,
  updateMaterialBrandRequest,
  getMaterialUnitsRequest,
  createMaterialUnitRequest,
  updateMaterialUnitRequest,
  deactivateMaterialUnitRequest,
  getOperationalAreasRequest,
  deactivateMaterialFamilyRequest,
  deactivateMaterialCodeRequest,
  deactivateMaterialTypeRequest,
  deactivateMaterialBrandRequest,
  deactivateOperationalAreaRequest,
  createOperationalAreaRequest,
  updateOperationalAreaRequest,
  getSuppliersRequest,
  createSupplierRequest,
  updateSupplierRequest,
  deactivateSupplierRequest,
  getTagsRequest,
  getActiveTagsRequest,
  createTagRequest,
  updateTagRequest,
  deactivateTagRequest,
} from '../services/materialsApi';

export const materialQueryKeys = {
  all: ['materials'],
  lists: () => [...materialQueryKeys.all, 'list'],
  list: (filters) => [...materialQueryKeys.lists(), filters],
  categories: (filters) => [...materialQueryKeys.all, 'categories', filters],
  rankings: () => [...materialQueryKeys.all, 'rankings'],
  families: (filters) => [...materialQueryKeys.all, 'families', filters],
  codes: (filters) => [...materialQueryKeys.all, 'codes', filters],
  types: (filters) => [...materialQueryKeys.all, 'types', filters],
  brands: (filters) => [...materialQueryKeys.all, 'brands', filters],
  locations: (filters) => [...materialQueryKeys.all, 'locations', filters],
  units: (filters) => [...materialQueryKeys.all, 'units', filters],
  suppliers: (filters) => [...materialQueryKeys.all, 'suppliers', filters],
  tags: (filters) => [...materialQueryKeys.all, 'tags', filters],
};

const buildMaterialParams = (filters = {}) => {
  const params = {
    pageSize: filters.pageSize || 20,
    page: filters.page || 1,
  };

  if (filters.search) params.search = filters.search;
  if (filters.material_category_id) {
    params.material_category_id = filters.material_category_id;
  }
  if (filters.family_uuid) params.family_uuid = filters.family_uuid;
  if (filters.material_type) params.material_type = filters.material_type;
  if (filters.default_unit) params.default_unit = filters.default_unit;

  if (filters.status === 'all') {
    params.include_inactive = 'true';
  }

  return params;
};

const buildSubcatalogParams = (filters = {}) => {
  const params = {
    pageSize: filters.pageSize || filters.limit || 20,
    page: filters.page || 1,
  };

  if (filters.search) params.search = filters.search;
  
  // El backend BaseCatalogService.js hace:
  // if (status !== undefined) { where.is_active = status === 'ACTIVE'; }
  // Por lo tanto, si status es 'all' o 'inactive', mapearlo para evitar que mandemos 'status=all' (que filtraría todo a inactivo)
  if (filters.status === 'active') {
    params.status = 'ACTIVE';
  } else if (filters.status === 'inactive') {
    params.status = 'INACTIVE';
  } else if (filters.status === 'all') {
    params.include_inactive = 'true';
  }

  return params;
};

const getPayload = (response) => {
  const root = response?.data ?? response;

  if (root?.message && typeof root.message === 'object') {
    return root.message;
  }

  if (root?.data && typeof root.data === 'object') {
    return root.data;
  }

  return root;
};

const normalizeMaterialsResponse = (response) => {
  const root = response?.data ?? response;
  const payload = getPayload(response);
  const resolvedMeta = response?.meta || root?.meta;

  if (Array.isArray(payload)) {
    return {
      items: payload,
      meta: resolvedMeta || { total: payload.length },
    };
  }

  const items =
    payload?.items ??
    payload?.materials ??
    payload?.rows ??
    [];

  return {
    items: Array.isArray(items) ? items : [],
    meta: resolvedMeta || { total: Number(payload?.total) || items.length || 0 },
  };
};

const normalizeCategoriesResponse = (response) => {
  const payload = getPayload(response);
  const root = response?.data ?? response;
  const resolvedMeta = response?.meta || root?.meta;

  if (Array.isArray(payload)) {
    return { items: payload, meta: resolvedMeta || { total: payload.length } };
  }

  const items =
    payload?.items ??
    payload?.categories ??
    payload?.rows ??
    [];

  return { 
    items: Array.isArray(items) ? items : [], 
    meta: resolvedMeta || { total: items.length } 
  };
};

export const useMaterialsQuery = (filters, options = {}) => {
  return useQuery({
    queryKey: materialQueryKeys.list(filters),
    queryFn: async () => {
      const response = await getMaterialsRequest(buildMaterialParams(filters));
      return normalizeMaterialsResponse(response);
    },
    enabled: options.enabled ?? true,
  });
};

export const useMaterialCategoriesQuery = (filters = {}) => {
  return useQuery({
    queryKey: materialQueryKeys.categories(filters),
    queryFn: async () => {
      const response = await getMaterialCategoriesRequest(filters);
      return normalizeCategoriesResponse(response);
    },
    staleTime: 1000 * 60 * 5,
  });
};

export const useRankingsQuery = () => {
  return useQuery({
    queryKey: materialQueryKeys.rankings(),
    queryFn: async () => {
      const response = await getRankingsRequest();
      return normalizeCategoriesResponse(response); // We can reuse this normalizer
    },
    staleTime: 1000 * 60 * 60, // 1 hour
  });
};

export const useCreateMaterialMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: createMaterialRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.lists() });
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.all });
      queryClient.invalidateQueries({ queryKey: ['families'] });
      queryClient.invalidateQueries({ queryKey: ['material-types'] });
      queryClient.invalidateQueries({ queryKey: ['material-brands'] });
      queryClient.invalidateQueries({ queryKey: ['material-units'] });
      queryClient.invalidateQueries({ queryKey: ['material-codes'] });
      queryClient.invalidateQueries({ queryKey: ['tags'] });
      queryClient.invalidateQueries({ queryKey: ['active-tags'] });
    },
  });
};

export const useUpdateMaterialMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: updateMaterialRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.lists() });
    },
  });
};

export const useDeactivateMaterialMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: deactivateMaterialRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.lists() });
    },
  });
};

export const useCreateMaterialCategoryMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: createMaterialCategoryRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.all });
    },
  });
};

export const useUpdateMaterialCategoryMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: updateMaterialCategoryRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.all });
    },
  });
};

export const useDeactivateMaterialCategoryMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: deactivateMaterialCategoryRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.all });
    },
  });
};

// --- FAMILIES ---
export const useMaterialFamiliesQuery = (filters = { pageSize: 'all' }) => {
  return useQuery({
    queryKey: materialQueryKeys.families(filters),
    queryFn: async () => {
      const response = await getMaterialFamiliesRequest(buildSubcatalogParams(filters));
      return normalizeCategoriesResponse(response);
    },
    staleTime: 1000 * 60 * 5,
  });
};

export const useCreateMaterialFamilyMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createMaterialFamilyRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useUpdateMaterialFamilyMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateMaterialFamilyRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

// --- CODES (ARTICULOS) ---
export const useMaterialCodesQuery = (filters = { pageSize: 'all' }) => {
  return useQuery({
    queryKey: materialQueryKeys.codes(filters),
    queryFn: async () => {
      const response = await getMaterialCodesRequest(buildSubcatalogParams(filters));
      return normalizeCategoriesResponse(response);
    },
    staleTime: 1000 * 60 * 5,
  });
};

export const useCreateMaterialCodeMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createMaterialCodeRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useUpdateMaterialCodeMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateMaterialCodeRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

// --- TYPES ---
export const useMaterialTypesQuery = (filters = { pageSize: 'all' }) => {
  return useQuery({
    queryKey: materialQueryKeys.types(filters),
    queryFn: async () => {
      const response = await getMaterialTypesRequest(buildSubcatalogParams(filters));
      return normalizeCategoriesResponse(response);
    },
    staleTime: 1000 * 60 * 5,
  });
};

export const useCreateMaterialTypeMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createMaterialTypeRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useUpdateMaterialTypeMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateMaterialTypeRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

// --- BRANDS ---
export const useMaterialBrandsQuery = (filters = { pageSize: 'all' }) => {
  return useQuery({
    queryKey: materialQueryKeys.brands(filters),
    queryFn: async () => {
      const response = await getMaterialBrandsRequest(buildSubcatalogParams(filters));
      return normalizeCategoriesResponse(response);
    },
    staleTime: 1000 * 60 * 5,
  });
};

export const useCreateMaterialBrandMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createMaterialBrandRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useUpdateMaterialBrandMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateMaterialBrandRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

// --- UNITS ---
export const useMaterialUnitsQuery = (filters = { pageSize: 'all' }) => {
  return useQuery({
    queryKey: materialQueryKeys.units(filters),
    queryFn: async () => {
      const response = await getMaterialUnitsRequest(buildSubcatalogParams(filters));
      return normalizeCategoriesResponse(response);
    },
    staleTime: 1000 * 60 * 5,
  });
};

export const useSuppliersQuery = (filters = { pageSize: 'all' }) => {
  return useQuery({
    queryKey: materialQueryKeys.suppliers(filters),
    queryFn: async () => {
      const response = await getSuppliersRequest(buildSubcatalogParams(filters));
      return normalizeCategoriesResponse(response);
    },
    staleTime: 1000 * 60 * 5,
  });
};

export const useCreateSupplierMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createSupplierRequest,
    onSuccess: () => {
      queryClient.invalidateQueries(materialQueryKeys.suppliers());
    },
  });
};

export const useUpdateSupplierMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateSupplierRequest,
    onSuccess: () => {
      queryClient.invalidateQueries(materialQueryKeys.suppliers());
    },
  });
};

export const useCreateMaterialUnitMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createMaterialUnitRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useUpdateMaterialUnitMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateMaterialUnitRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useOperationalAreasQuery = (filters = { pageSize: 'all' }) => {
  return useQuery({
    queryKey: materialQueryKeys.locations(filters),
    queryFn: async () => {
      const response = await getOperationalAreasRequest(buildSubcatalogParams(filters));
      return normalizeCategoriesResponse(response);
    },
  });
};

export const useOperationalAreaMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data) =>
      data.id ? updateOperationalAreaRequest(data) : createOperationalAreaRequest(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.all });
    },
  });
};

export const useDeactivateMaterialFamilyMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateMaterialFamilyRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useDeactivateMaterialCodeMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateMaterialCodeRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useDeactivateMaterialTypeMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateMaterialTypeRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useDeactivateMaterialBrandMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateMaterialBrandRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useDeactivateOperationalAreaMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateOperationalAreaRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useDeactivateSupplierMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateSupplierRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

export const useDeactivateMaterialUnitMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateMaterialUnitRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};

// === TAGS ===

export const useTagsQuery = (filters = {}) => {
  return useQuery({
    queryKey: materialQueryKeys.tags(filters),
    queryFn: async () => {
      const { data } = await getTagsRequest(filters);
      return data?.data || [];
    },
    staleTime: 5 * 60 * 1000,
  });
};

export const useActiveTagsQuery = () => {
  return useQuery({
    queryKey: [...materialQueryKeys.all, 'tags', 'active'],
    queryFn: async () => {
      const { data } = await getActiveTagsRequest();
      return data?.data || [];
    },
    staleTime: 5 * 60 * 1000,
  });
};

export const useCreateTagMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createTagRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.all });
    },
  });
};

export const useUpdateTagMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateTagRequest,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: materialQueryKeys.all });
    },
  });
};

export const useDeactivateTagMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deactivateTagRequest,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: materialQueryKeys.all }),
  });
};
