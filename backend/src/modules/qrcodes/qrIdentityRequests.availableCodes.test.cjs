'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
test('available QR response exposes the active-state predicate used by the query', async () => {
  const modelPath = require.resolve('../../database/models');
  const previous = require.cache[modelPath];
  let queryOptions;
  const qrCode = {
    get: () => ({ id: 22, qr_code: 'EXT-000000053', batch_id: 22, status: 'UNASSIGNED',
      is_active: true, assigned_area_id: 2, purpose: 'TEST_ONLY', batch: { assigned_area_id: 2 } }),
  };
  require.cache[modelPath] = {
    id: modelPath, filename: modelPath, loaded: true,
    exports: { QrCode: { findAndCountAll: async options => {
      queryOptions = options;
      return { rows: [qrCode], count: 1 };
    } } },
  };

  let service;
  try {
    service = require('./qrIdentityRequests.service');
  } finally {
    delete require.cache[require.resolve('./qrIdentityRequests.service')];
    if (previous) require.cache[modelPath] = previous;
    else delete require.cache[modelPath];
  }

  const result = await service.listAvailableQrCodesForWarehouse({ id: 1, role: { code: 'ADMIN_ALM' },
    area: { id: 2, code: 'ALMACEN' } }, 500, 0);
  assert.deepEqual(queryOptions.where, { status: 'UNASSIGNED', is_active: true });
  assert.ok(queryOptions.attributes.includes('is_active'));
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].is_active, true);
  assert.equal(result.items[0].batch_assigned_area_id, 2);
});
