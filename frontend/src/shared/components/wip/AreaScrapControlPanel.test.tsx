import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AreaScrapControlPanel } from './AreaScrapControlPanel';

const renderWithQuery = (ui: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

describe('AreaScrapControlPanel', () => {
  it('muestra KPIs del backend y permite registrar peso en báscula de una merma sin pesar', async () => {
    const onWeighScrapLog = vi.fn().mockResolvedValue({ success: true });
    const onUpdated = vi.fn();

    renderWithQuery(
      <AreaScrapControlPanel
        areaLabel="Laminado"
        scrapSummary={{
          logs_count: 1,
          unweighed_count: 1,
          total_scrap_meters: 25,
          total_scrap_weight_kg: 0,
          total_good_meters: 975,
          total_good_weight_kg: 120,
          scrap_percentage_by_meters: 2.5,
          telares_observations_count: 0,
          telares_defect_meters: 0,
          telares_defect_weight_kg: 0,
        }}
        scrapLogs={[
          {
            id: 42,
            source_qr: 'QR-TEL-001',
            output_qr: 'QR-LAM-001',
            output_pti_code: 'PTI-LAM-01',
            specification_code: 'LAM-STD-01',
            processed_meters: 1000,
            good_meters: 975,
            scrap_meters: 25,
            good_weight_kg: 120,
            scrap_weight_kg: null,
            reason: null,
            recorded_by: 'Operador Prueba',
            created_at: '2026-12-24T12:00:00.000Z',
          },
        ]}
        telaresObservations={[]}
        onWeighScrapLog={onWeighScrapLog}
        onUpdated={onUpdated}
      />
    );

    expect(screen.getByText('2.5%')).toBeTruthy();
    expect(screen.getByText('1 registro(s)')).toBeTruthy();
    expect(screen.getByText('Sin pesar')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Registrar Peso en Báscula/i }));
    fireEvent.change(screen.getByPlaceholderText(/Peso real en kg/i), { target: { value: '4.75' } });
    fireEvent.change(screen.getByPlaceholderText(/Motivo/i), { target: { value: 'Arranque laminadora' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar Peso/i }));

    await waitFor(() => {
      expect(onWeighScrapLog).toHaveBeenCalledWith(42, {
        scrap_weight_kg: 4.75,
        reason: 'Arranque laminadora',
      });
      expect(onUpdated).toHaveBeenCalledTimes(1);
    });
  });
});
