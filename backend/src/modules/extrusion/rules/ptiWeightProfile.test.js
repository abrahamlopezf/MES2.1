'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateMeasuredRackNetMaterialKg,
  calculateSpoolNetWeightKg,
  normalizeRackTransfers,
  resolvePtiWeightProfile,
  splitSpoolsByDestination,
} = require('./ptiWeightProfile');

test('converts an average that includes empty-spool tare to net material weight', () => {
  const profile = resolvePtiWeightProfile({
    unitWeightKg: 5.2,
    emptySpoolWeightKg: 0.2,
    unitWeightIncludesSpoolTare: true,
  });
  assert.equal(profile.netUnitWeightKg, 5);
  assert.equal(calculateSpoolNetWeightKg({ spools: 3, profile }), 15);
});

test('uses the average directly when it excludes the empty spool', () => {
  const profile = resolvePtiWeightProfile({
    unitWeightKg: 5,
    emptySpoolWeightKg: 0.2,
    unitWeightIncludesSpoolTare: false,
  });
  assert.equal(profile.netUnitWeightKg, 5);
});

test('keeps an unconfigured average unknown and rejects weight based transfer', () => {
  const profile = resolvePtiWeightProfile({
    unitWeightKg: null,
    emptySpoolWeightKg: null,
    unitWeightIncludesSpoolTare: null,
  });
  assert.equal(profile.netUnitWeightKg, null);
  assert.throws(
    () => calculateSpoolNetWeightKg({ spools: 2, profile }),
    (error) => error.code === 'PTI_NET_WEIGHT_PROFILE_REQUIRED',
  );
});

test('rejects a nonpositive calculated net weight', () => {
  assert.throws(
    () => resolvePtiWeightProfile({
      unitWeightKg: 0.2,
      emptySpoolWeightKg: 0.2,
      unitWeightIncludesSpoolTare: true,
    }),
    (error) => error.code === 'PTI_NET_WEIGHT_INVALID',
  );
});

test('calculates measured rack material after both rack and spool tare', () => {
  assert.equal(calculateMeasuredRackNetMaterialKg({
    grossWeightKg: 17.4,
    rackTareWeightKg: 2.2,
    spools: 3,
    emptySpoolWeightKg: 0.2,
  }), 14.6);
});

test('splits a multi-rack withdrawal across available creel capacity and floor WIP', () => {
  assert.deepEqual(splitSpoolsByDestination({ requestedSpools: 30, freeCreelSpools: 22 }), {
    creelSpools: 22,
    floorSpools: 8,
  });
  assert.deepEqual(splitSpoolsByDestination({ requestedSpools: 10, freeCreelSpools: 12 }), {
    creelSpools: 10,
    floorSpools: 0,
  });
});

test('normalizes multiple source racks and rejects duplicates or incomplete scan rows', () => {
  assert.deepEqual(normalizeRackTransfers([
    { rack_id: '4', scanned_qr: ' QR-A ', spools_to_load: '15' },
    { rack_id: 5, scanned_qr: 'QR-B', spools_to_load: 10 },
  ]), [
    { rackId: 4, scannedQr: 'QR-A', spools: 15 },
    { rackId: 5, scannedQr: 'QR-B', spools: 10 },
  ]);
  assert.throws(
    () => normalizeRackTransfers([
      { rack_id: 4, scanned_qr: 'QR-A', spools_to_load: 1 },
      { rack_id: 4, scanned_qr: 'QR-A', spools_to_load: 1 },
    ]),
    (error) => error.code === 'PTI_DUPLICATE_RACK_TRANSFER',
  );
  assert.throws(
    () => normalizeRackTransfers([{ rack_id: 4, scanned_qr: '', spools_to_load: 1 }]),
    (error) => error.code === 'PTI_CONTAINER_QR_REQUIRED',
  );
});