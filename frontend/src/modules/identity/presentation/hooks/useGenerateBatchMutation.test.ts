import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  mutations: [] as Array<Record<string, any>>,
  invalidateQueries: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: Record<string, any>) => { mocks.mutations.push(options); return {}; },
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
vi.mock('../../../../core/api/client', () => ({ apiClient: { post: mocks.post } }));

import { useGenerateBatchMutation } from './useGenerateBatchMutation';

describe('useGenerateBatchMutation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mutations.length = 0;
  });

  it('persists optional batch notes through the existing QR batch endpoint', async () => {
    mocks.post.mockResolvedValue({ data: { data: { batch: { id: 34 } } } });
    useGenerateBatchMutation();

    await mocks.mutations[0].mutationFn({
      plantId: 'MTY',
      areaId: 'ALM',
      tokenType: 'QR',
      amount: 2,
      requestedBy: 'QA User',
      mainAreaId: 'ALM',
      nomenclature_prefix: 'ALM',
      notes: 'TEST_ONLY · TFQA-20261214-A',
    });

    expect(mocks.post).toHaveBeenCalledWith('/qr/batches', {
      quantity: 2,
      nomenclature_prefix: 'ALM',
      area_code: 'ALMACEN',
      notes: 'TEST_ONLY · TFQA-20261214-A',
    });
  });
});
