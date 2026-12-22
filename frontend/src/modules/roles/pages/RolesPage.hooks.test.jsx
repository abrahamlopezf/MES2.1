import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const rolePageMocks = vi.hoisted(() => ({
  permissions: new Set(),
  user: { role: { code: 'OPERADOR_ALM' }, area: { id: 1, code: 'ALMACEN', name: 'Almacén' } },
  getRolesRequest: vi.fn(),
  getPermissionsRequest: vi.fn(),
  getAreasRequest: vi.fn(),
  createRoleRequest: vi.fn(),
  updateRoleRequest: vi.fn(),
  deleteRoleRequest: vi.fn(),
}));

vi.mock('../../../store/authStore', () => ({
  useAuthStore: () => ({
    user: rolePageMocks.user,
    hasPermission: (permission) => rolePageMocks.permissions.has(permission),
  }),
}));

vi.mock('../../../utils/authHelpers', () => ({
  isAdminUser: () => false,
  isAreaAdminUser: () => false,
  isSupervisorUser: () => false,
  getUserAreaCode: () => 'ALMACEN',
}));

vi.mock('../../areas/services/areasApi', () => ({
  getAreasRequest: rolePageMocks.getAreasRequest,
}));

vi.mock('../services/rolesApi', () => ({
  createRoleRequest: rolePageMocks.createRoleRequest,
  deleteRoleRequest: rolePageMocks.deleteRoleRequest,
  getRolesRequest: rolePageMocks.getRolesRequest,
  updateRoleRequest: rolePageMocks.updateRoleRequest,
}));

vi.mock('../../permissions/services/permissionsApi', () => ({
  getPermissionsRequest: rolePageMocks.getPermissionsRequest,
}));

vi.mock('../../../shared/components/auth/PermissionGate', () => ({
  PermissionGate: ({ children, permission }) =>
    rolePageMocks.permissions.has(permission) ? children : null,
}));

vi.mock('@/components/shared/CollapsibleFilterPanel', () => ({
  default: ({ children }) => <div>{children}</div>,
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const router = await importOriginal();
  return {
    ...router,
    Navigate: ({ to }) => <div data-testid="roles-redirect">Redirigiendo a {to}</div>,
  };
});

import RolesPage from './RolesPage';

describe('RolesPage permission transitions', () => {
  beforeEach(() => {
    rolePageMocks.permissions.clear();
    vi.clearAllMocks();
    rolePageMocks.getRolesRequest.mockResolvedValue({ data: [] });
    rolePageMocks.getPermissionsRequest.mockResolvedValue({ data: [] });
  });

  it('keeps Hooks stable and does not fetch role data before read permission is granted', async () => {
    const renderPage = () => (
      <MemoryRouter initialEntries={['/roles']}>
        <Routes>
          <Route path="/roles" element={<RolesPage />} />
          <Route path="/users" element={<div>Usuarios</div>} />
        </Routes>
      </MemoryRouter>
    );

    const view = render(renderPage());
    expect(screen.getByTestId('roles-redirect').textContent).toContain('/users');
    expect(rolePageMocks.getRolesRequest).not.toHaveBeenCalled();
    expect(rolePageMocks.getPermissionsRequest).not.toHaveBeenCalled();

    rolePageMocks.permissions.add('roles.read');
    view.rerender(renderPage());

    expect(await screen.findByRole('heading', { name: 'Gestión de Roles' })).toBeDefined();
    await waitFor(() => expect(rolePageMocks.getRolesRequest).toHaveBeenCalledTimes(1));
    expect(rolePageMocks.getPermissionsRequest).toHaveBeenCalledTimes(1);
  });
});
