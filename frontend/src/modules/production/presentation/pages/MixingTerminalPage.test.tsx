import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MixingTerminalPage } from './MixingTerminalPage';

const mocks = vi.hoisted(() => ({
  refetchHistory: vi.fn(),
  refetchTickets: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isLoading: false, refetch: mocks.refetchTickets }),
}));
vi.mock('@/core/api/apiClient', () => ({ apiClient: { get: vi.fn() } }));
vi.mock('../../../extrusion/hooks/useExtrusionMixing', () => ({
  useFormulas: () => ({ data: [] }),
  usePreparedMixHistory: () => ({
    data: [],
    isLoading: false,
    isError: false,
    refetch: mocks.refetchHistory,
  }),
}));
vi.mock('@/components/shared/CollapsibleFilterPanel', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <section>{children}</section>,
}));
vi.mock('@/design-system', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
  CardContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Badge: ({ children, ...props }: React.HTMLAttributes<HTMLSpanElement>) => <span {...props}>{children}</span>,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  Icon: () => null,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
vi.mock('../components/MixingTerminalForm', () => ({ MixingTerminalForm: () => null }));
vi.mock('@/shared/components/auth/PermissionGate', () => ({
  PermissionGate: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/MixContainersPrintModal', () => ({ MixContainersPrintModal: () => null }));
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError, info: vi.fn() },
}));

describe('MixingTerminalPage refresh feedback', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows an error when history refresh reports failure', async () => {
    mocks.refetchHistory.mockResolvedValue({ isError: true });

    render(<MixingTerminalPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('No se pudo actualizar la información del Centro de Mezclado.');
    });
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.refetchTickets).not.toHaveBeenCalled();
  });

  it('shows success only after history refresh completes successfully', async () => {
    let resolveRefetch!: (result: { isError: boolean }) => void;
    mocks.refetchHistory.mockReturnValue(new Promise((resolve) => { resolveRefetch = resolve; }));

    render(<MixingTerminalPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    resolveRefetch({ isError: false });

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Historial actualizado.'));
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.refetchTickets).not.toHaveBeenCalled();
  });

  it('shows an error when history refresh rejects', async () => {
    mocks.refetchHistory.mockRejectedValue(new Error('network unavailable'));

    render(<MixingTerminalPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar' }));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });
});
