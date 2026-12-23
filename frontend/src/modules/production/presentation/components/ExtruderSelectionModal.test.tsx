import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ExtruderSelectionModal } from './ExtruderSelectionModal';

const mocks = vi.hoisted(() => ({
  logout: vi.fn(),
  user: { area: { code: 'EXTRUSION' }, role: { code: 'OPERADOR_EXTRUSION' } },
  machines: [
    { id: 1, name: 'EXTRUSORA 1', status: 'ACTIVE', type: 'STANDARD' },
  ],
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mocks.machines, isLoading: false }),
}));
vi.mock('../../../../store/authStore', () => ({
  useAuthStore: () => ({ user: mocks.user, logout: mocks.logout }),
}));
vi.mock('../../../../utils/authHelpers', () => ({ isAdminUser: () => false }));
vi.mock('../../../../design-system', () => ({
  Card: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  Icon: () => null,
}));

const CurrentPath = () => <output aria-label="Ruta actual">{useLocation().pathname}</output>;

const renderModal = () => render(
  <MemoryRouter initialEntries={['/production/extrusion']}>
    <Routes>
      <Route path="/production/extrusion" element={<><ExtruderSelectionModal /><CurrentPath /></>} />
      <Route path="/login" element={<CurrentPath />} />
    </Routes>
  </MemoryRouter>,
);

describe('ExtruderSelectionModal safe exit', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('allows logout and returns to login without selecting a machine', async () => {
    mocks.logout.mockResolvedValue(undefined);
    renderModal();

    expect(screen.getByRole('heading', { name: 'Inicio de Turno' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirmar Estación' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar sesión y salir' }));

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByLabelText('Ruta actual')).toHaveTextContent('/login'));
  });

  it('keeps station confirmation disabled until an active machine is selected', () => {
    renderModal();
    const confirmButton = screen.getByRole('button', { name: 'Confirmar Estación' });

    expect(confirmButton).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /EXTRUSORA 1/ }));
    expect(confirmButton).toBeEnabled();
  });
});
