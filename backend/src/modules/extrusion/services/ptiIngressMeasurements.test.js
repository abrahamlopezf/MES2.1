'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolvePtiIngressMeasurement,
  assertSingleRackForUnknownStandard,
  resolvePtiRackWeights,
} = require('../rules/ptiIngressMeasurements');
const { resolvePtiWeightProfile } = require('../rules/ptiWeightProfile');

test('uses measured KG and physical count when the PTI standard is unknown', () => {
  assert.deepEqual(resolvePtiIngressMeasurement({
    quantity: 3,
    scaleWeightKg: 4.826,
    standardUnitWeightKg: null,
  }), {
    pieces: 3,
    netWeightKg: 4.826,
    standardUnitWeightKg: null,
    weightSource: 'BASCULA',
    pieceCountSource: 'PHYSICAL',
  });
});

test('does not estimate a count without a confirmed standard', () => {
  assert.throws(
    () => resolvePtiIngressMeasurement({ quantity: 0, scaleWeightKg: 4.826, standardUnitWeightKg: null }),
    (error) => error.code === 'PTI_PHYSICAL_COUNT_REQUIRED',
  );
});

test('requires a scale reading when no standard is confirmed', () => {
  assert.throws(
    () => resolvePtiIngressMeasurement({ quantity: 3, scaleWeightKg: null, standardUnitWeightKg: null }),
    (error) => error.code === 'PTI_MEASURED_WEIGHT_REQUIRED',
  );
});

test('retains the existing estimate path when a confirmed standard exists', () => {
  assert.deepEqual(resolvePtiIngressMeasurement({
    quantity: null,
    scaleWeightKg: 12.4,
    standardUnitWeightKg: 5,
  }), {
    pieces: 2,
    netWeightKg: 12.4,
    standardUnitWeightKg: 5,
    weightSource: 'BASCULA',
    pieceCountSource: 'ESTIMATED',
  });
  assert.deepEqual(resolvePtiIngressMeasurement({
    quantity: 2,
    scaleWeightKg: null,
    standardUnitWeightKg: 5,
  }), {
    pieces: 2,
    netWeightKg: 10,
    standardUnitWeightKg: 5,
    weightSource: 'ESTIMADO',
    pieceCountSource: 'PHYSICAL',
  });
});

test('scale-only piece estimate uses net weight when catalog average includes spool tare', () => {
  const profile = resolvePtiWeightProfile({ unitWeightKg: 5.2, emptySpoolWeightKg: 0.2, unitWeightIncludesSpoolTare: true });
  assert.equal(profile.netUnitWeightKg, 5);
  assert.equal(resolvePtiIngressMeasurement({ quantity: undefined, scaleWeightKg: 10, standardUnitWeightKg: profile.netUnitWeightKg }).pieces, 2);
});

test('requires one rack for an aggregate scale reading without a standard', () => {
  assert.doesNotThrow(() => assertSingleRackForUnknownStandard(null, 1));
  assert.throws(
    () => assertSingleRackForUnknownStandard(null, 2),
    (error) => error.code === 'PTI_UNKNOWN_WEIGHT_SINGLE_RACK_REQUIRED',
  );
});

test('rack balance prefers measured KG and leaves unknown tare/gross unknown', () => {
  assert.deepEqual(resolvePtiRackWeights({
    quantity: 3,
    standardUnitWeightKg: 5,
    traceableNetWeightKg: 14.826,
    tareWeightKg: null,
  }), {
    netWeightKg: 14.83,
    tareWeightKg: null,
    grossWeightKg: null,
  });
  assert.deepEqual(resolvePtiRackWeights({
    quantity: 3,
    standardUnitWeightKg: null,
    traceableNetWeightKg: null,
    tareWeightKg: null,
  }), {
    netWeightKg: null,
    tareWeightKg: null,
    grossWeightKg: null,
  });
});