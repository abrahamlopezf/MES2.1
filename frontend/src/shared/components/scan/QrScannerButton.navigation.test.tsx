import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { QrScannerButton } from './QrScannerButton';

vi.mock('@/design-system/components/scanner-overlay/CameraScanner', () => ({
  CameraScanner: ({ title }: { title: string }) => <div role="dialog" aria-label={title}>Escáner abierto</div>,
}));

describe('QR scanner button selectors', () => {
  it('exposes the field-specific title while the visible button is named Escanear', () => {
    render(<QrScannerButton title="Escanear QR virgen para el rack" onScan={vi.fn()} />);
    const button = screen.getByTitle('Escanear QR virgen para el rack');
    expect(screen.getByRole('button', { name: 'Escanear' })).toBe(button);
    fireEvent.click(button);
    expect(screen.getByRole('dialog', { name: 'Escanear QR virgen para el rack' })).toBeTruthy();
  });
});
