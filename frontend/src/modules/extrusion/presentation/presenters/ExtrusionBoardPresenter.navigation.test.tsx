import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ExtrusionBoardPresenter, type ExtrusionBoardPresenterProps } from './ExtrusionBoardPresenter';

vi.mock('@/store/authStore', () => ({ useAuthStore: () => ({ user: null }) }));
vi.mock('@/utils/authHelpers', () => ({ canViewCosts: () => false }));

describe('extrusion board machine navigation', () => {
  it('selects the source machine and opens its grouped queue before activation', () => {
    const queue = (id: number, qr: string) => ({ id, extruder_id: 2, formula_id: 8,
      process_preparation_id: id + 20, consumption_order_qr_id: qr, status: 'EN_ESPERA',
      formula: { id: 8, code: 'TEST_ONLY', name: 'Fórmula TEST_ONLY' },
      allowed_actions: ['SWITCH_QUEUE'], actionContract: { verified: true, route: 'POST /queue/switch', allowedAction: 'SWITCH_QUEUE' } });
    const group = (id: number, waiting: unknown[]) => ({ machine: { id, name: `Extrusora ${id}`, code: `EXT-0${id}`, status: 'ACTIVE' },
      active: null, paused: [], waiting, total_in_queue: waiting.length });
    const onOpenSwitchModal = vi.fn();
    const props = { queues: [group(1, []), group(2, [queue(3, 'TEST_ONLY_SOURCE'), queue(4, 'TEST_ONLY_OTHER')])],
      formulas: [], quickPtiProducts: [], isLoading: false, isError: false, isSwitchModalOpen: false,
      isPendingPtiPromptOpen: false, isEnqueueModalOpen: false, onOpenSwitchModal } as unknown as ExtrusionBoardPresenterProps;
    render(<ExtrusionBoardPresenter {...props} />);
    const nav = screen.getByRole('group', { name: 'Seleccionar extrusora' });
    const source = within(nav).getByRole('button', { name: /Extrusora 2/ });
    expect(source.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(source);
    expect(source.getAttribute('aria-pressed')).toBe('true');
    const panel = document.getElementById('selected-machine-details')!;
    const card = within(panel).getByText('TEST_ONLY_SOURCE').closest('article')!;
    const details = card.closest('details')!;
    expect(details.hasAttribute('open')).toBe(false);
    fireEvent.click(details.querySelector('summary')!);
    expect(details.hasAttribute('open')).toBe(true);
    fireEvent.click(within(card).getByRole('button', { name: 'Priorizar / Activar' }));
    expect(onOpenSwitchModal).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }), null);
  });
});
