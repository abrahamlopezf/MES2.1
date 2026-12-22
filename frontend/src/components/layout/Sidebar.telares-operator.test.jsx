import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Sidebar from './Sidebar';

const state = vi.hoisted(() => ({ user: { role: { code: 'OPERADOR_TELARES' } } }));

vi.mock('../../store/authStore', () => ({
  useAuthStore: () => ({
    user: state.user,
    logout: vi.fn(),
    hasPermission: () => false,
    hasAnyPermission: () => false,
  }),
}));

vi.mock('../../modules/users/hooks/useUsers', () => ({
  useUsersQuery: () => ({ data: [] }),
}));

describe('Sidebar for a Telares operator without catalog permissions', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('exposes only the authorized Telares terminal navigation', () => {
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    render(
      <MemoryRouter initialEntries={['/production/telares']}>
        <Sidebar isOpen={false} setIsOpen={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'Terminal de Telares' })).toHaveAttribute('href', '/production/telares');
    expect(screen.queryByRole('link', { name: 'Catálogo Telas / Bandas' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Órdenes de Consumo (ODC)' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Control de Merma/Scrap' })).not.toBeInTheDocument();
  });
});