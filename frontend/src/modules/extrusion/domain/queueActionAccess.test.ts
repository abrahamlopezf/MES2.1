import { describe, expect, it } from 'vitest';
import { hasAllowedQueueAction } from './queueActionAccess';
import type { ExtruderQueue } from '../types/extrusion.types';

const queue = (overrides: Partial<ExtruderQueue> = {}) => ({
  id: 1,
  extruder_id: 2,
  consumption_order_qr_id: 'MIX-1',
  formula_id: 10,
  priority: 1,
  status: 'EN_ESPERA',
  ...overrides,
}) as ExtruderQueue;

describe('route-bound extrusion queue actions', () => {
  it('requires both allowed_actions and the exact verified switch route contract', () => {
    const valid = queue({
      allowed_actions: ['SWITCH_QUEUE'],
      actionContract: {
        verified: true,
        route: 'POST /queue/switch',
        allowedAction: 'SWITCH_QUEUE',
      },
    });
    expect(hasAllowedQueueAction(valid, 'SWITCH_QUEUE', 'POST /queue/switch')).toBe(true);
    expect(hasAllowedQueueAction(valid, 'SWITCH_QUEUE', 'POST /queue/transfer-container')).toBe(false);
    expect(hasAllowedQueueAction(queue({
      ...valid,
      allowed_actions: [],
    }), 'SWITCH_QUEUE', 'POST /queue/switch')).toBe(false);
    expect(hasAllowedQueueAction(queue({
      ...valid,
      actionContract: { ...valid.actionContract, verified: false },
    }), 'SWITCH_QUEUE', 'POST /queue/switch')).toBe(false);
  });

  it('requires the transfer action to name the exact verified transfer route', () => {
    const valid = queue({
      allowed_actions: ['TRANSFER_CONTAINER'],
      transferActionContract: {
        verified: true,
        route: 'POST /queue/transfer-container',
        allowedAction: 'TRANSFER_CONTAINER',
      },
    });
    expect(hasAllowedQueueAction(valid, 'TRANSFER_CONTAINER', 'POST /queue/transfer-container')).toBe(true);
    expect(hasAllowedQueueAction(valid, 'TRANSFER_CONTAINER', 'POST /queue/switch')).toBe(false);
    expect(hasAllowedQueueAction(queue({
      ...valid,
      transferActionContract: { ...valid.transferActionContract, allowedAction: 'SWITCH_QUEUE' },
    }), 'TRANSFER_CONTAINER', 'POST /queue/transfer-container')).toBe(false);
  });

  it('fails closed when action metadata is absent or malformed', () => {
    expect(hasAllowedQueueAction(queue(), 'SWITCH_QUEUE', 'POST /queue/switch')).toBe(false);
    expect(hasAllowedQueueAction(queue({
      allowed_actions: ['SWITCH_QUEUE'],
    }), 'SWITCH_QUEUE', 'POST /queue/switch')).toBe(false);
    expect(hasAllowedQueueAction(queue({
      allowed_actions: ['SWITCH_QUEUE'],
      actionContract: { verified: true, route: 'GET /queue/switch', allowedAction: 'SWITCH_QUEUE' },
    }), 'SWITCH_QUEUE', 'POST /queue/switch')).toBe(false);
  });
});
