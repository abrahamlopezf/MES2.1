'use strict';

const {
  areaCode,
  normalizeCredentialText,
  readField,
  roleCode,
} = require('../qa-authentication/credential-parser.cjs');

const INVENTORY_READ_PERMISSIONS = Object.freeze(['warehouse.read', 'inventory.view']);
const LOTS_READ_PERMISSIONS = Object.freeze(['warehouse.read', 'inventory.view', 'lotes.view']);
const LOT_DETAILS_READ_PERMISSIONS = Object.freeze(['warehouse.read', 'inventory.view', 'lotes.view', 'lotes.detail']);

function parseWarehouseObserverCredential(source) {
  const blocks = normalizeCredentialText(source, 'industrial warehouse observer credentials')
    .split(/\n[ \t]*\n+/)
    .map((block) => block.trim())
    .filter(Boolean);
  const candidates = [];

  for (const block of blocks) {
    const role = roleCode(readField(block, 'role'));
    if (role !== 'SUP_ALM') continue;

    const username = readField(block, 'username');
    const password = readField(block, 'password');
    const areaLabel = areaCode(readField(block, 'area'));
    const area = areaCode(readField(block, 'area_code'));
    if (!username || !password || area !== 'ALMACEN' || areaLabel !== 'ALMACEN') {
      throw new Error('Protected industrial SUP_ALM credential record is incomplete or has an unexpected area.');
    }
    candidates.push({ username, password, role, area });
  }

  if (candidates.length !== 1) {
    throw new Error('Protected industrial accounts must contain exactly one SUP_ALM account for ALMACEN.');
  }
  return candidates[0];
}

function unwrapResponse(body) {
  let value = body;
  for (let depth = 0; depth < 3 && value && !Array.isArray(value) && value.data !== undefined; depth += 1) {
    value = value.data;
  }
  return value;
}

function validateWarehouseObserverIdentity(status, body, expectedAreaId) {
  const current = unwrapResponse(body);
  const role = String(current?.role?.code || '').toUpperCase();
  const area = String(current?.area?.code || '').toUpperCase();
  const areaId = Number(current?.area?.id) || null;
  const permissions = Array.isArray(current?.permissions)
    ? [...new Set(current.permissions.map((permission) => String(permission).toLowerCase()))].sort()
    : [];
  const hasInventoryRead = INVENTORY_READ_PERMISSIONS.some((permission) => permissions.includes(permission));
  const hasLotsRead = LOTS_READ_PERMISSIONS.some((permission) => permissions.includes(permission));
  const hasLotDetailsRead = LOT_DETAILS_READ_PERMISSIONS.some((permission) => permissions.includes(permission));
  const valid = Number(status) === 200
    && role === 'SUP_ALM'
    && area === 'ALMACEN'
    && Number.isFinite(Number(expectedAreaId))
    && areaId === Number(expectedAreaId)
    && hasInventoryRead
    && hasLotsRead
    && hasLotDetailsRead;

  let reason = null;
  if (Number(status) !== 200) reason = 'AUTH_ME_HTTP_STATUS';
  else if (role !== 'SUP_ALM' || area !== 'ALMACEN' || areaId !== Number(expectedAreaId)) reason = 'OBSERVER_IDENTITY_MISMATCH';
  else if (!hasInventoryRead) reason = 'INVENTORY_READ_PERMISSION_MISSING';
  else if (!hasLotsRead) reason = 'LOTS_READ_PERMISSION_MISSING';
  else if (!hasLotDetailsRead) reason = 'LOT_DETAILS_READ_PERMISSION_MISSING';

  return {
    valid,
    reason,
    authorization: {
      role,
      area,
      areaId,
      inventory_read: hasInventoryRead,
      lots_read: hasLotsRead,
      lot_details_read: hasLotDetailsRead,
      relevant_permissions: permissions.filter((permission) => [
        ...new Set([...INVENTORY_READ_PERMISSIONS, ...LOTS_READ_PERMISSIONS, ...LOT_DETAILS_READ_PERMISSIONS]),
      ].includes(permission)),
    },
  };
}

module.exports = {
  parseWarehouseObserverCredential,
  validateWarehouseObserverIdentity,
};
