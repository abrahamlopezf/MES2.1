'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ACTION_KEY,
  ACTION_ROUTE,
  ACTION_API_PATH,
  TRANSFER_ACTION_KEY,
  TRANSFER_ACTION_ROUTE,
  TRANSFER_ACTION_API_PATH,
  POLICY_VERSION,
  hasQueueRouteAccess,
  evaluateQueueSwitchCapability,
  evaluateQueueTransferCapability,
} = require('./queueSwitchCapability');

const supervisor = { id: 12, role: { code: 'SUPERVISOR_EXTRUSION' } };
const activeShift = { id: 71, status: 'ABIERTO', supervisor_id: 12, handoff_ready_at: null };
const waitingQueue = { id: 901, status: 'EN_ESPERA' };

function evaluate(overrides = {}) {
  return evaluateQueueSwitchCapability({
    actor: supervisor,
    shiftSession: activeShift,
    shiftExpired: false,
    queue: waitingQueue,
    machineActive: true,
    formulaCompatible: true,
    ...overrides,
  });
}

test('queue route access matches the extrusion route role allowlist and keeps other areas excluded', () => {
  for (const role of ['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN', 'ADMIN_EXT', 'ADMIN_EXTRUSION',
    'SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION', 'OPERADOR_EXTRUSION']) {
    assert.equal(hasQueueRouteAccess({ id: 1, role: { code: role } }), true, role);
  }
  for (const role of ['ADMIN_ALM', 'WAREHOUSEMAN', 'ADMIN_TELARES', 'SUPERVISOR_TELARES', 'ADMIN_GLOBO', 'OPERADOR_LAMINADO']) {
    assert.equal(hasQueueRouteAccess({ id: 1, role: { code: role } }), false, role);
  }
});

test('publishes a route-bound action only when route role, live shift and formula compatibility agree', () => {
  const result = evaluate();
  assert.deepEqual(result.allowed_actions, [ACTION_KEY]);
  assert.deepEqual(result.actionContract, {
    verified: true,
    route: ACTION_ROUTE,
    allowedAction: ACTION_KEY,
    policyVersion: POLICY_VERSION,
    shiftSessionId: 71,
  });
  assert.equal(ACTION_API_PATH, '/api/extrusion/queue/switch');
});

test('fails closed for missing/expired/handoff shifts, supervisor ownership mismatch, inactive machines, incompatible formulas and unsupported queue states', () => {
  const cases = [
    [{ shiftSession: null }, 'ACTIVE_SHIFT_REQUIRED'],
    [{ shiftExpired: undefined }, 'SHIFT_EXPIRED_OR_UNVERIFIED'],
    [{ shiftExpired: true }, 'SHIFT_EXPIRED_OR_UNVERIFIED'],
    [{ shiftSession: { ...activeShift, handoff_ready_at: '2026-12-14T08:00:00Z' } }, 'SHIFT_HANDOFF_PENDING'],
    [{ shiftSession: { ...activeShift, supervisor_id: 13 } }, 'SHIFT_OWNER_MISMATCH'],
    [{ machineActive: false }, 'MACHINE_INACTIVE'],
    [{ formulaCompatible: false }, 'FORMULA_MACHINE_INCOMPATIBLE'],
    [{ queue: { ...waitingQueue, status: 'ACTIVA' } }, 'QUEUE_STATUS_NOT_SWITCHABLE'],
    [{ samePreparedBatchAsActive: true }, 'SAME_PREPARED_BATCH_AUTO_CONTINUES'],
    [{ actor: { id: 0, role: { code: 'OPERADOR_EXTRUSION' } } }, 'ROUTE_ACCESS_REQUIRED'],
    [{ actor: { id: 2, role: { code: 'ADMIN_ALM' } } }, 'ROUTE_ACCESS_REQUIRED'],
  ];

  for (const [overrides, reason] of cases) {
    const result = evaluate(overrides);
    assert.deepEqual(result.allowed_actions, [], reason);
    assert.equal(result.actionContract.verified, false, reason);
    assert.equal(result.actionContract.reason, reason, reason);
  }
});

test('allows a paused queue through the same backend route capability; QR proof remains a mutation validation', () => {
  const result = evaluate({ queue: { id: 902, status: 'PAUSADA' } });
  assert.deepEqual(result.allowed_actions, [ACTION_KEY]);
  assert.equal(result.actionContract.verified, true);
});

test('publishes a transfer action only for a waiting queue with balance, an unloaded QR, an active shift and a compatible destination', () => {
  const result = evaluateQueueTransferCapability({
    actor: supervisor,
    shiftSession: activeShift,
    shiftExpired: false,
    queue: { id: 902, status: 'EN_ESPERA' },
    machineActive: true,
    positiveBalance: true,
    queueUnloaded: true,
    eligibleDestination: true,
  });
  assert.deepEqual(result.allowed_actions, [TRANSFER_ACTION_KEY]);
  assert.deepEqual(result.actionContract, {
    verified: true,
    route: TRANSFER_ACTION_ROUTE,
    allowedAction: TRANSFER_ACTION_KEY,
    policyVersion: POLICY_VERSION,
    shiftSessionId: 71,
  });
  assert.equal(TRANSFER_ACTION_API_PATH, '/api/extrusion/queue/transfer-container');
});

test('fails closed for transfer without its exact route, shift, balance, unload state or compatible destination', () => {
  const base = {
    actor: supervisor,
    shiftSession: activeShift,
    shiftExpired: false,
    queue: { id: 902, status: 'EN_ESPERA' },
    machineActive: true,
    positiveBalance: true,
    queueUnloaded: true,
    eligibleDestination: true,
  };
  const cases = [
    [{ actor: { id: 12, role: { code: 'ADMIN_ALM' } } }, 'ROUTE_ACCESS_REQUIRED'],
    [{ shiftSession: null }, 'ACTIVE_SHIFT_REQUIRED'],
    [{ shiftExpired: true }, 'SHIFT_EXPIRED_OR_UNVERIFIED'],
    [{ queue: { id: 902, status: 'ACTIVA' } }, 'QUEUE_STATUS_NOT_TRANSFERABLE'],
    [{ positiveBalance: false }, 'QUEUE_BALANCE_UNAVAILABLE'],
    [{ queueUnloaded: false }, 'QUEUE_ALREADY_LOADED'],
    [{ eligibleDestination: false }, 'NO_COMPATIBLE_ACTIVE_DESTINATION'],
  ];
  for (const [overrides, reason] of cases) {
    const result = evaluateQueueTransferCapability({ ...base, ...overrides });
    assert.deepEqual(result.allowed_actions, [], reason);
    assert.equal(result.actionContract.verified, false, reason);
    assert.equal(result.actionContract.reason, reason, reason);
  }
});
