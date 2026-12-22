import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const authState = vi.hoisted(() => ({ user: null as any }));

vi.mock('../store/authStore', () => ({
  useAuthStore: () => ({ user: authState.user }),
}));

import { WarehouseRoute } from './SuperAdminRoute';

const renderWarehouseRoute = (path: string, user: any) => {
  authState.user = user;

  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/warehouse/orders"
          element={<WarehouseRoute><div>Órdenes de Consumo</div></WarehouseRoute>}
        />
        <Route
          path="/warehouse/inventory"
          element={<WarehouseRoute><div>Inventario de Almacén</div></WarehouseRoute>}
        />
        <Route path="/dashboard" element={<div>Dashboard</div>} />
      </Routes>
    </MemoryRouter>,
  );
};

describe('WarehouseRoute', () => {
  beforeEach(() => {
    authState.user = null;
  });

  it.each([
    'EXTRUSION',
    'TELARES',
    'LAMINADO',
    'GLOBO',
    'CORTE',
    'CONFECCION',
    'IMPRENTA',
    'PEGADO',
    'ENSAMBLADO',
    'ETIQUETADO',
    'DOBLADO',
    'PRENSADO',
  ])('permite abrir ODC a usuarios del área %s', (areaCode) => {
    renderWarehouseRoute('/warehouse/orders?area_id=2', {
      role: { code: `OPERADOR_${areaCode}` },
      area: { code: areaCode },
    });

    expect(screen.getByText('Órdenes de Consumo')).toBeTruthy();
  });

  it('mantiene denegado el inventario de almacén para un usuario de producción', () => {
    renderWarehouseRoute('/warehouse/inventory', {
      role: { code: 'SUPERVISOR_TELARES' },
      area: { code: 'TELARES' },
    });

    expect(screen.getByText('Dashboard')).toBeTruthy();
    expect(screen.queryByText('Inventario de Almacén')).toBeNull();
  });

  it('conserva el acceso a ODC e inventario para el rol de almacén', () => {
    const { unmount } = renderWarehouseRoute('/warehouse/orders', {
      role: { code: 'WAREHOUSEMAN' },
      area: { code: 'ALMACEN' },
    });
    expect(screen.getByText('Órdenes de Consumo')).toBeTruthy();

    unmount();
    renderWarehouseRoute('/warehouse/inventory', {
      role: { code: 'WAREHOUSEMAN' },
      area: { code: 'ALMACEN' },
    });
    expect(screen.getByText('Inventario de Almacén')).toBeTruthy();
  });

  it('no abre ODC a un usuario de un área ajena a producción', () => {
    renderWarehouseRoute('/warehouse/orders', {
      role: { code: 'SUPERVISOR_CALIDAD' },
      area: { code: 'CALIDAD' },
    });

    expect(screen.getByText('Dashboard')).toBeTruthy();
    expect(screen.queryByText('Órdenes de Consumo')).toBeNull();
  });
});
