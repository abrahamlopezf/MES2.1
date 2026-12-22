import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  queries: [] as Array<Record<string, any>>,
  mutations: [] as Array<Record<string, any>>,
  invalidateQueries: vi.fn(),
}));

vi.mock('../../../../api/axiosClient', () => ({ default: { get: mocks.get, post: mocks.post } }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, any>) => { mocks.queries.push(options); return {}; },
  useMutation: (options: Record<string, any>) => { mocks.mutations.push(options); return {}; },
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));

import {
  useAvailableQrCodesQuery,
  useCreateIdentityRequestMutation,
  useFulfillIdentityRequestMutation,
  useIdentityRequestsQuery,
} from './useIdentityRequests';

describe('QR identity request API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queries.length = 0;
    mocks.mutations.length = 0;
  });

  it('uses the backend mounted route for listing requests and available virgin QR', async () => {
    mocks.get.mockResolvedValue({ data: { data: { items: [] } } });

    useIdentityRequestsQuery();
    useAvailableQrCodesQuery(true, 500);
    await mocks.queries[0].queryFn();
    await mocks.queries[1].queryFn();

    expect(mocks.get).toHaveBeenNthCalledWith(1, '/qr/identity-requests');
    expect(mocks.get).toHaveBeenNthCalledWith(2, '/qr/identity-requests/available-codes', { params: { limit: 500, offset: 500 } });
  });

  it('uses the backend mounted route for creating and fulfilling requests', async () => {
    mocks.post.mockResolvedValue({ data: { data: { id: 17 } } });

    useCreateIdentityRequestMutation();
    useFulfillIdentityRequestMutation();
    await mocks.mutations[0].mutationFn({ requested_quantity: 1, notes: 'Contenedor de prueba' });
    await mocks.mutations[1].mutationFn({ requestId: 17, qrCodeIds: [88] });

    expect(mocks.post).toHaveBeenNthCalledWith(1, '/qr/identity-requests', { requested_quantity: 1, notes: 'Contenedor de prueba' });
    expect(mocks.post).toHaveBeenNthCalledWith(2, '/qr/identity-requests/17/fulfill', { qr_code_ids: [88] });
  });
});
