import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScanAndTransformModal } from './ScanAndTransformModal';

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('@/design-system', () => ({ Button: 'button', Input: 'input', Badge: 'span' }));
vi.mock('@/design-system/components/Icon/googleIconCompat', () => ({
  QrCode: 'span', ShieldCheck: 'span', AlertOctagon: 'span', CheckCircle2: 'span',
  X: 'span', Layers: 'span', ArrowRight: 'span', Loader2: 'span', Printer: 'span',
  Copy: 'span', DollarSign: 'span', Compass: 'span',
}));
vi.mock('@/shared/components/scan/QrScannerButton', () => ({ QrScannerButton: () => null }));
vi.mock('@/store/authStore', () => ({ useAuthStore: () => ({ user: null }) }));
vi.mock('@/utils/authHelpers', () => ({ canViewCosts: () => false }));
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }));

describe('ScanAndTransformModal multi-output contract', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('sends unique scanned QR outputs and keeps the retry key stable', async () => {
    const transformRoll = vi.fn()
      .mockRejectedValueOnce(new Error('temporary connection loss'))
      .mockResolvedValueOnce({
        success: true,
        outputs: [
          { id: 10, roll_code: 'OUT-10', qr_code: 'VIRGIN-10', meters: 60, weight_kg: 12, next_allowed_stage: 'VENTA' },
          { id: 11, roll_code: 'OUT-11', qr_code: 'VIRGIN-11', meters: 40, weight_kg: 8, next_allowed_stage: 'VENTA' },
        ],
        roll: { next_allowed_stage: 'VENTA' },
      });
    const api = {
      verifyScan: vi.fn().mockResolvedValue({
        is_allowed: true,
        roll: { id: 3, roll_code: 'INPUT-3', meters: '100.00', weight_kg: '20.00', route: ['TELARES', 'LAMINADO'] },
        compatible_specifications: [{ id: 8, code: 'TEST-LAM', name: 'Test Lamination', process_type: 'COATING', max_outputs_per_input: 2 }],
      }),
      transformRoll,
    };
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => 'retry-key-1') });

    render(<ScanAndTransformModal isOpen onClose={vi.fn()} area="LAMINADO" api={api} />);
    fireEvent.change(screen.getByPlaceholderText(/Escanea o escribe el código/), { target: { value: 'INPUT-3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verificar QR' }));

    await screen.findByLabelText('Etiqueta QR virgen asignada a LAMINADO *');
    fireEvent.change(screen.getByLabelText('Etiqueta QR virgen asignada a LAMINADO *'), { target: { value: 'virgin-10' } });
    fireEvent.change(screen.getByLabelText('Metros medidos (m) *'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Peso medido (kg) *'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Agregar rollo' }));

    const qrInputs = screen.getAllByLabelText('Etiqueta QR virgen asignada a LAMINADO *');
    fireEvent.change(qrInputs[1], { target: { value: 'virgin-11' } });
    fireEvent.change(screen.getByLabelText('Metros medidos (m) *', { selector: '#output-meters-1' }), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Peso medido (kg) *', { selector: '#output-weight-1' }), { target: { value: '8' } });

    const submit = screen.getByRole('button', { name: /Confirmar Transformación en LAMINADO/ });
    fireEvent.click(submit);
    await waitFor(() => expect(transformRoll).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));

    fireEvent.click(submit);
    await waitFor(() => expect(transformRoll).toHaveBeenCalledTimes(2));
    expect(transformRoll.mock.calls[0][0].outputs).toEqual([
      { virgin_qr_code: 'VIRGIN-10', meters_out: 60, weight_out_kg: 12 },
      { virgin_qr_code: 'VIRGIN-11', meters_out: 40, weight_out_kg: 8 },
    ]);
    expect(transformRoll.mock.calls[1][0].idempotency_key).toBe(transformRoll.mock.calls[0][0].idempotency_key);
    expect(await screen.findByText('OUT-11')).toBeTruthy();
    expect(screen.getByText('VIRGIN-10')).toBeTruthy();
  });
});