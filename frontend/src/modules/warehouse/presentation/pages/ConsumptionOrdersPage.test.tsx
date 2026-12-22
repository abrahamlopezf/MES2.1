import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsumptionOrdersPage } from './ConsumptionOrdersPage';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  user: { role: { code: 'ADMIN_ALM' } },
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

vi.mock('../../../../api/axiosClient', () => ({ default: { get: mocks.get } }));
vi.mock('../../../../store/authStore', () => ({ useAuthStore: () => ({ user: mocks.user }) }));
vi.mock('../components/ConsumptionOrderDetailsModal', () => ({ ConsumptionOrderDetailsModal: () => null }));
vi.mock('../components/CreateConsumptionOrderModal', () => ({ CreateConsumptionOrderModal: () => null }));
vi.mock('../../../../components/shared/CollapsibleFilterPanel', () => ({
  CollapsibleFilterPanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

describe('ConsumptionOrdersPage loading recovery', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('shows a retry state instead of reporting an empty list after a request fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.get.mockRejectedValueOnce(new Error('network unavailable'));
    mocks.get.mockResolvedValueOnce({ data: [] });

    render(<ConsumptionOrdersPage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudieron cargar las órdenes.');
    expect(screen.queryByText('No hay órdenes')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    await waitFor(() => expect(screen.getByText('No hay órdenes')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
