'use strict';

const ACTION_KEY = 'SWITCH_QUEUE';
const ACTION_ROUTE = 'POST /queue/switch';
const ACTION_API_PATH = '/api/extrusion/queue/switch';
const TRANSFER_ACTION_KEY = 'TRANSFER_CONTAINER';
const TRANSFER_ACTION_ROUTE = 'POST /queue/transfer-container';
const TRANSFER_ACTION_API_PATH = '/api/extrusion/queue/transfer-container';
const POLICY_VERSION = 'extrusion-queue-switch-v1';

const EXECUTIVE_ROLES = new Set(['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN']);
const EXTRUSION_ROLES = new Set([
  'ADMIN_EXT',
  'ADMIN_EXTRUSION',
  'SUPERVISOR_EXTRUSION',
  'SUPERVISOR_DE_EXTRUSION',
  'OPERADOR_EXTRUSION',
]);
const OTHER_AREA_ROLES = new Set([
  'ADMIN_ALM', 'ADMIN_ALMACEN', 'WAREHOUSEMAN', 'ADMIN_TELARES', 'ADMIN_TEL',
  'SUPERVISOR_TELARES', 'OPERADOR_TELARES', 'ADMIN_GLOBO', 'SUPERVISOR_GLOBO',
  'OPERADOR_GLOBO', 'ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO',
]);
const SUPERVISOR_ROLES = new Set(['SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION']);

function normalizeRoleCode(role) {
  return String(role || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

function getRoleCode(actor) {
  return normalizeRoleCode(actor?.role?.code || actor?.role?.name || actor?.role);
}

// Mirrors requireExtrusionAccess for the queue endpoint. Executives keep the
// same precedence as the route middleware; other-area users stay excluded.
function hasQueueRouteAccess(actor) {
  const roleCode = getRoleCode(actor);
  if (EXECUTIVE_ROLES.has(roleCode)) return true;
  return EXTRUSION_ROLES.has(roleCode) && !OTHER_AREA_ROLES.has(roleCode);
}

function evaluateQueueSwitchCapability({
  actor,
  shiftSession,
  shiftExpired,
  queue,
  machineActive,
  formulaCompatible,
  samePreparedBatchAsActive = false,
} = {}) {
  const roleCode = getRoleCode(actor);
  let reason = null;

  if (!hasQueueRouteAccess(actor) || !Number.isInteger(Number(actor?.id)) || Number(actor?.id) <= 0) {
    reason = 'ROUTE_ACCESS_REQUIRED';
  } else if (!shiftSession || shiftSession.status !== 'ABIERTO' || !Number(shiftSession.id)) {
    reason = 'ACTIVE_SHIFT_REQUIRED';
  } else if (SUPERVISOR_ROLES.has(roleCode) && Number(shiftSession.supervisor_id) !== Number(actor.id)) {
    reason = 'SHIFT_OWNER_MISMATCH';
  } else if (shiftSession.handoff_ready_at) {
    reason = 'SHIFT_HANDOFF_PENDING';
  } else if (shiftExpired !== false) {
    // Missing expiry evidence fails closed, matching requireActiveShift().
    reason = 'SHIFT_EXPIRED_OR_UNVERIFIED';
  } else if (machineActive !== true) {
    reason = 'MACHINE_INACTIVE';
  } else if (!['EN_ESPERA', 'PAUSADA'].includes(String(queue?.status || '').toUpperCase())) {
    reason = 'QUEUE_STATUS_NOT_SWITCHABLE';
  } else if (formulaCompatible !== true) {
    reason = 'FORMULA_MACHINE_INCOMPATIBLE';
  } else if (samePreparedBatchAsActive) {
    reason = 'SAME_PREPARED_BATCH_AUTO_CONTINUES';
  }

  const allowed = reason === null;
  return {
    allowed_actions: allowed ? [ACTION_KEY] : [],
    actionContract: {
      verified: allowed,
      route: ACTION_ROUTE,
      allowedAction: allowed ? ACTION_KEY : null,
      policyVersion: POLICY_VERSION,
      ...(allowed ? { shiftSessionId: Number(shiftSession.id) } : { reason }),
    },
  };
}

function evaluateQueueTransferCapability({
  actor,
  shiftSession,
  shiftExpired,
  queue,
  machineActive,
  positiveBalance,
  queueUnloaded,
  eligibleDestination,
} = {}) {
  const roleCode = getRoleCode(actor);
  let reason = null;

  if (!hasQueueRouteAccess(actor) || !Number.isInteger(Number(actor?.id)) || Number(actor?.id) <= 0) {
    reason = 'ROUTE_ACCESS_REQUIRED';
  } else if (!shiftSession || shiftSession.status !== 'ABIERTO' || !Number(shiftSession.id)) {
    reason = 'ACTIVE_SHIFT_REQUIRED';
  } else if (SUPERVISOR_ROLES.has(roleCode) && Number(shiftSession.supervisor_id) !== Number(actor.id)) {
    reason = 'SHIFT_OWNER_MISMATCH';
  } else if (shiftSession.handoff_ready_at) {
    reason = 'SHIFT_HANDOFF_PENDING';
  } else if (shiftExpired !== false) {
    reason = 'SHIFT_EXPIRED_OR_UNVERIFIED';
  } else if (machineActive !== true) {
    reason = 'MACHINE_INACTIVE';
  } else if (String(queue?.status || '').toUpperCase() !== 'EN_ESPERA') {
    reason = 'QUEUE_STATUS_NOT_TRANSFERABLE';
  } else if (positiveBalance !== true) {
    reason = 'QUEUE_BALANCE_UNAVAILABLE';
  } else if (queueUnloaded !== true) {
    reason = 'QUEUE_ALREADY_LOADED';
  } else if (eligibleDestination !== true) {
    reason = 'NO_COMPATIBLE_ACTIVE_DESTINATION';
  }

  const allowed = reason === null;
  return {
    allowed_actions: allowed ? [TRANSFER_ACTION_KEY] : [],
    actionContract: {
      verified: allowed,
      route: TRANSFER_ACTION_ROUTE,
      allowedAction: allowed ? TRANSFER_ACTION_KEY : null,
      policyVersion: POLICY_VERSION,
      ...(allowed ? { shiftSessionId: Number(shiftSession.id) } : { reason }),
    },
  };
}

module.exports = {
  ACTION_KEY,
  ACTION_ROUTE,
  ACTION_API_PATH,
  TRANSFER_ACTION_KEY,
  TRANSFER_ACTION_ROUTE,
  TRANSFER_ACTION_API_PATH,
  POLICY_VERSION,
  normalizeRoleCode,
  hasQueueRouteAccess,
  evaluateQueueSwitchCapability,
  evaluateQueueTransferCapability,
};
