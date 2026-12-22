import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WarehouseInventoryPage } from './WarehouseInventoryPage';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  navigate: vi.fn(),
  setSearchParams: vi.fn(),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [new URLSearchParams(), mocks.setSearchParams],
}));

vi.mock('../../../../api/axiosClient', () => ({ default: { get: mocks.get } }));
vi.mock('../../../../store/authStore', () => ({
  useAuthStore: () => ({
    user: { role: { code: 'ADMIN_ALM' } },
    hasPermission: () => false,
  }),
}));
vi.mock('../../../../utils/authHelpers', () => ({ canViewCosts: () => false }));
vi.mock('../../../../hooks/useDebouncedValue', () => ({ useDebouncedValue: (value: string) => value }));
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
vi.mock('../components/BajaBottomSheet.container', () => ({ BajaBottomSheet: () => null }));
vi.mock('../components/InfoBottomSheet.container', () => ({ InfoBottomSheet: () => null }));
vi.mock('../components/ConsumoBottomSheet.container', () => ({ ConsumoBottomSheet: () => null }));
vi.mock('../components/ManualEntryBottomSheet.container', () => ({ ManualEntryBottomSheet: () => null }));
vi.mock('@/design-system/components/Icon/googleIconCompat', () => ({
  MapPin: () => null,
  Loader2: () => null,
  RefreshCw: () => null,
  QrCode: () => null,
  ShieldAlert: () => null,
  FilterX: () => null,
  Info: () => null,
  X: () => null,
  Layers: () => null,
  Trash2: () => null,
  ChevronUp: () => null,
  ChevronDown: () => null,
}));
vi.mock('../../../../design-system', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  TopBar: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
}));

let queryClient: QueryClient;

function renderPage() {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <WarehouseInventoryPage />
    </QueryClientProvider>,
  );
}

describe('WarehouseInventoryPage error recovery', () => {
  afterEach(() => {
    cleanup();
    queryClient?.clear();
    mocks.get.mockReset();
    vi.clearAllMocks();
  });

  it('offers retry after an inventory request fails and renders the returned stock', async () => {
    mocks.get
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({
        data: {
          data: {
            total: 1,
            items: [{
              material_id: 7,
              material: {
                id: 7,
                name: 'Resina de prueba',
                internal_code: 'MAT-QA-007',
                ranking: { nomenclature: 'PP' },
                base_unit: { code: 'kg' },
              },
              amount: 12,
              warehouse_amount: 12,
            }],
          },
        },
      });

    renderPage();

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo cargar el inventario');
    expect(screen.getAllByText(/Inventario no disponible/)).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    expect(await screen.findAllByText('Resina de prueba')).toHaveLength(2);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it('does not present an unresolved inventory request as zero stock', async () => {
    let resolveRequest: ((response: { data: { data: { total: number; items: never[] } } }) => void) | undefined;
    mocks.get.mockImplementation(() => new Promise((resolve) => { resolveRequest = resolve; }));

    renderPage();

    expect(screen.getByText('Cargando existencias…')).toBeInTheDocument();
    expect(screen.queryByText('0 Total en Stock')).not.toBeInTheDocument();

    resolveRequest?.({ data: { data: { total: 0, items: [] } } });

    expect(await screen.findByText('0 Total en Stock')).toBeInTheDocument();
  });

  it('hides previous filter results while the new inventory query loads and fails safely', async () => {
    let rejectRequest: ((error: Error) => void) | undefined;
    mocks.get
      .mockResolvedValueOnce({
        data: {
          data: {
            total: 1,
            items: [{
              material_id: 7,
              material: { id: 7, name: 'Material anterior', internal_code: 'MAT-QA-007', ranking: { nomenclature: 'PP' }, base_unit: { code: 'kg' } },
              amount: 12,
              warehouse_amount: 12,
            }],
          },
        },
      })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject; }));

    renderPage();
    expect(await screen.findAllByText('Material anterior')).toHaveLength(2);

    fireEvent.change(screen.getByPlaceholderText('Buscar por QR, lote o material'), { target: { value: 'otro material' } });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));

    expect(screen.getAllByText('Actualizando inventario…').length).toBeGreaterThan(0);
    expect(screen.queryAllByText('Material anterior')).toHaveLength(0);

    rejectRequest?.(new Error('network unavailable'));

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo cargar el inventario');
    expect(screen.queryAllByText('Material anterior')).toHaveLength(0);
    expect(screen.queryByText('0 Total en Stock')).not.toBeInTheDocument();
  });

  it('disables row actions when a refresh fails and only cached inventory remains', async () => {
    mocks.get
      .mockResolvedValueOnce({
        data: {
          data: {
            total: 1,
            items: [{
              material_id: 7,
              material: { id: 7, name: 'Existencia anterior', internal_code: 'MAT-QA-007', ranking: { nomenclature: 'PP' }, base_unit: { code: 'kg' } },
              amount: 12,
              warehouse_amount: 12,
            }],
          },
        },
      })
      .mockRejectedValueOnce(new Error('network unavailable'));

    renderPage();
    expect(await screen.findAllByText('Existencia anterior')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo actualizar el inventario');
    expect(screen.getAllByText('Existencia anterior')).toHaveLength(2);
    expect(screen.getAllByTitle('Ver detalles').every(button => (button as HTMLButtonElement).disabled)).toBe(true);
  });
});
