import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('../hooks/useGenerateBatchMutation', () => ({
  useGenerateBatchMutation: () => ({ mutate: mocks.mutate, isPending: false }),
}));
vi.mock('../hooks/useIdentityBatches', () => ({
  useIdentityBatchesQuery: () => ({ data: [], isLoading: false }),
}));
vi.mock('../../../qrcodes/hooks/useQrQueries', () => ({ useAreasQuery: () => ({ data: [] }) }));
vi.mock('../../../../store/authStore', () => ({
  useAuthStore: () => ({ user: { id: 1, first_name: 'QA', last_name: 'Operator', role: { code: 'ADMIN' } } }),
}));
vi.mock('../../../../utils/authHelpers', () => ({ isAdminUser: () => true, isSupervisorUser: () => false }));
vi.mock('../../../qrcodes/access/qrBatchAccess', () => ({ canManageQrBatches: () => true }));
vi.mock('../../../../hooks/useBottomSheetAnimation', () => ({
  useBottomSheetAnimation: (isOpen: boolean) => ({
    isRendered: isOpen,
    animateIn: isOpen,
    sheetRef: { current: null },
    currentY: 0,
    handlers: { onTouchStart: vi.fn(), onTouchMove: vi.fn(), onTouchEnd: vi.fn() },
  }),
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: mocks.toastError, info: vi.fn() } }));
vi.mock('@/design-system/components/Icon/googleIconCompat', () => ({
  Plus: () => null,
  X: () => null,
  Printer: () => null,
  TreeDeciduous: () => null,
  ChevronDown: () => null,
  ChevronUp: () => null,
  Package2: () => null,
  Send: () => null,
  QrCode: () => null,
}));
vi.mock('../components/ThermalQrPrintDialog', () => ({ ThermalQrPrintDialog: () => null }));

import { GenerateBatchPage } from './GenerateBatchPage';

function openBatchForm() {
  render(<GenerateBatchPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Generar Nuevo Lote' }));
  return screen.getByRole('dialog', { name: 'Generar Nuevo Lote' });
}

describe('GenerateBatchPage batch notes', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows optional notes with a 500-character limit and sends them through the existing mutation', async () => {
    openBatchForm();
    const notes = screen.getByRole('textbox', { name: /Notas del lote/ }) as HTMLTextAreaElement;
    expect(notes).toHaveAttribute('maxLength', '500');
    expect(screen.getByText('0/500')).toBeInTheDocument();

    const namespace = 'TEST_ONLY · TFQA-20261214-A';
    fireEvent.change(notes, { target: { value: namespace } });
    expect(screen.getByText(`${namespace.length}/500`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Generar Lote' }));

    await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
    expect(mocks.mutate.mock.calls[0][0]).toMatchObject({
      amount: 1,
      notes: namespace,
      nomenclature_prefix: 'ALM',
    });
  });

  it('rejects notes beyond the 500-character contract without generating a batch', async () => {
    openBatchForm();
    const notes = screen.getByRole('textbox', { name: /Notas del lote/ }) as HTMLTextAreaElement;
    fireEvent.change(notes, { target: { value: 'N'.repeat(501) } });
    fireEvent.click(screen.getByRole('button', { name: 'Generar Lote' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Las notas del lote no pueden exceder 500 caracteres');
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('Error de validación: notes');
  });
});
