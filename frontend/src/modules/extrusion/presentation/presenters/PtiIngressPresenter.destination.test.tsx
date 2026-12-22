import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PtiIngressPresenter, type PtiIngressPresenterProps } from './PtiIngressPresenter';

describe('PTI ingress destination from the backend', () => {
  const base = {
    racks: [{ id: 1, rack_code: 'TEST_ONLY_RACK', qr_code: 'TEST_ONLY_QR', current_quantity: 0, max_capacity: 100 }],
    formulas: [], activeQueues: [{ id: 3, extruder_id: 2, consumption_order_qr_id: 'TEST_ONLY_MIX', formula: { id: 8 } }],
    ptiProducts: [{ id: 9, code: 'TEST_ONLY_PTI', name: 'PTI de prueba', telares_subarea_code: 'TR', net_unit_weight_kg: 0.9 }],
    selectedExtruderId: 2, selectedPtiMaterialId: 9, selectedFormula: { id: 8 }, selectedRack: null,
    ingressMode: 'PIECES', quantityPieces: '50', scaleWeightKg: '', scrapWeightKg: '', notes: '',
    isLoading: false, isSubmitting: false, canViewCosts: false, lastBackflushingResult: null, massBalance: null,
    onSubmitIngress: vi.fn(),
  } as unknown as PtiIngressPresenterProps;

  it('uses the supplied machine destination even for a legacy PTI code', () => {
    render(<PtiIngressPresenter {...base} ptiIngressDestination="TELARES_ROLLO" />);
    expect(screen.getAllByText('Tejido Tela').length).toBeGreaterThan(0);
    expect((screen.getByRole('button', { name: 'Confirmar ingreso a rack' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('blocks ingress when the backend supplies no destination', () => {
    render(<PtiIngressPresenter {...base} ptiIngressDestination={null} />);
    expect((screen.getByRole('button', { name: 'Configura el destino del PTI' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('preserves the explicit PTI exclusion even if the machine has a destination', () => {
    const ptiProducts = [{ ...base.ptiProducts![0], telares_subarea_code: 'NO_APLICA' as const }];
    render(<PtiIngressPresenter {...base} ptiProducts={ptiProducts} ptiIngressDestination="TELARES_ROLLO" />);
    expect(screen.getAllByText('Fuera de Telares').length).toBeGreaterThan(0);
    expect((screen.getByRole('button', { name: 'Configura el destino del PTI' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
