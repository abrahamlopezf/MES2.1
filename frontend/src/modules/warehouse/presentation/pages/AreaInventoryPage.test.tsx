import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AreaInventoryPage } from './AreaInventoryPage';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock('../../../../api/axiosClient', () => ({ default: { get: mocks.get } }));
vi.mock('../../../../store/authStore', () => ({
  useAuthStore: () => ({
    user: { role: { code: 'SUPERVISOR_EXTRUSION' }, area_id: 2, area: { name: 'Extrusión' } },
  }),
}));
vi.mock('../../../materials/hooks/useMaterialsQueries', () => ({
  useActiveTagsQuery: () => ({ data: [] }),
  useMaterialFamiliesQuery: () => ({ data: { items: [] } }),
  useRankingsQuery: () => ({ data: { items: [] } }),
}));
vi.mock('../../../../components/tf-ui', () => ({ TFSelect: () => null }));
vi.mock('../../../../components/shared/CollapsibleFilterPanel', () => ({
  CollapsibleFilterPanel: ({ children, actions }: { children?: React.ReactNode; actions?: React.ReactNode }) => (
    <section>{actions}{children}</section>
  ),
}));
vi.mock('../components/ConsumptionOrderDetailsModal', () => ({ ConsumptionOrderDetailsModal: () => null }));
vi.mock('./components/AreaItemDetailsModal', () => ({ AreaItemDetailsModal: () => null }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/design-system/components/Icon/googleIconCompat', () => ({
  AlertCircle: () => null,
  ChevronRight: () => null,
  FilterX: () => null,
  QrCode: () => null,
  FileText: () => null,
  CheckCircle2: () => null,
  X: () => null,
  Package: () => null,
  Search: () => null,
  Loader2: () => null,
}));
vi.mock('../../../../design-system', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}));

let queryClient: QueryClient;

function renderPage() {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AreaInventoryPage />
    </QueryClientProvider>,
  );
}

describe('AreaInventoryPage error recovery', () => {
  afterEach(() => {
    cleanup();
    queryClient?.clear();
    mocks.get.mockReset();
    vi.clearAllMocks();
  });

  it('offers retry after an area inventory request fails and renders the returned stock', async () => {
    mocks.get
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({
        data: {
          items: [{
            id: 12,
            material: { name: 'Material de área QA', internal_code: 'AREA-QA-012', base_unit: { code: 'kg' } },
            amount: 8.5,
            lote: { folio: 'LOTE-QA-012' },
            qr_code: { qr_code: 'QR-QA-012' },
            updated_at: '2026-01-15T10:00:00.000Z',
          }],
        },
      });

    renderPage();

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo cargar el inventario del área');

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    expect(await screen.findByText('Material de área QA')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.get).toHaveBeenLastCalledWith('/warehouse/area-inventory', {
      params: { search: '', tag: '', family: '', ranking: '' },
    });
  });
});
