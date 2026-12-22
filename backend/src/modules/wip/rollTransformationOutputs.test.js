'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRollOutputs, hashTransformationRequest, configuredMaximum, idempotentResult, idempotencyInputQr, applyCostVisibility, allocateQuantityByWeights } = require('./rollTransformationOutputs');

const spec = { loom_roll_requirements: { max_outputs_per_input: 3 } };

test('accepts one-to-one and explicit one-to-many measurements with unique virgin QR identities', () => {
  const one = normalizeRollOutputs({
    specification: spec, virgin_qr_code: ' qr-a ', meters_out: 100, weight_out_kg: 24,
    input_meters: 100, input_weight_kg: 24,
  });
  assert.equal(one.output_count, 1);
  assert.equal(one.outputs[0].virgin_qr_code, 'QR-A');

  const many = normalizeRollOutputs({
    specification: spec,
    outputs: [
      { virgin_qr_code: 'qr-b', meters_out: 60, weight_out_kg: 14 },
      { virgin_qr_code: 'qr-c', meters_out: 40, weight_out_kg: 9 },
    ],
    input_meters: 100, input_weight_kg: 24,
  });
  assert.equal(many.output_count, 2);
  assert.equal(many.total_meters_out, 100);
  assert.equal(many.total_weight_out_kg, 23);
});

test('defaults to one output and accepts multiple outputs only in the explicit array', () => {
  const single = normalizeRollOutputs({
    specification: spec, virgin_qr_code: 'QR-A', meters_out: 100, weight_out_kg: 24, input_meters: 100,
  });
  assert.equal(single.output_count, 1);
  const many = normalizeRollOutputs({
    specification: spec, outputs: [
      { virgin_qr_code: 'QR-A', meters_out: 60, weight_out_kg: 14 },
      { virgin_qr_code: 'QR-B', meters_out: 40, weight_out_kg: 10 },
    ], input_meters: 100,
  });
  assert.equal(many.output_count, 2);
});

test('rejects reused QR identities, missing measurements, and excess output meters', () => {
  assert.throws(() => normalizeRollOutputs({
    specification: spec, outputs: [
      { virgin_qr_code: 'QR-A', meters_out: 50, weight_out_kg: 10 },
      { virgin_qr_code: 'qr-a', meters_out: 50, weight_out_kg: 10 },
    ], input_meters: 100,
  }), { code: 'OUTPUT_QR_DUPLICATE' });

  assert.throws(() => normalizeRollOutputs({
    specification: spec, outputs: [{ virgin_qr_code: 'QR-A', meters_out: 0, weight_out_kg: 10 }],
    input_meters: 100,
  }), { code: 'OUTPUT_MEASUREMENTS_INVALID' });

  assert.throws(() => normalizeRollOutputs({
    specification: spec, outputs: [{ virgin_qr_code: 'QR-A', meters_out: 101, weight_out_kg: 10 }],
    input_meters: 100,
  }), { code: 'PROCESS_METER_BALANCE' });
});

test('preserves the default, permits specification maxima above three, and enforces the technical ceiling', () => {
  assert.equal(configuredMaximum({ loom_roll_requirements: {} }), 1);
  assert.equal(configuredMaximum({ loom_roll_requirements: { max_outputs_per_input: 4 } }), 4);
  const fourOutputs = normalizeRollOutputs({
    specification: { loom_roll_requirements: { max_outputs_per_input: 4 } },
    outputs: Array.from({ length: 4 }, (_, index) => ({ virgin_qr_code: 'QR-' + index, meters_out: 25, weight_out_kg: 6 })),
    input_meters: 100,
  });
  assert.equal(fourOutputs.output_count, 4);
  assert.equal(configuredMaximum({ loom_roll_requirements: { max_outputs_per_input: 50 } }), 50);
  assert.throws(() => configuredMaximum({ loom_roll_requirements: { max_outputs_per_input: 51 } }), { code: 'INVALID_OUTPUT_CONFIGURATION' });
  assert.throws(() => normalizeRollOutputs({
    specification: spec, outputs: [{ virgin_qr_code: 'QR-A', meters_out: 50.005, weight_out_kg: 10 }], input_meters: 100,
  }), { code: 'OUTPUT_MEASUREMENTS_INVALID' });
  assert.throws(() => normalizeRollOutputs({
    specification: spec, outputs: [
      { virgin_qr_code: 'QR-A', meters_out: 25, weight_out_kg: 5 },
      { virgin_qr_code: 'QR-B', meters_out: 25, weight_out_kg: 5 },
      { virgin_qr_code: 'QR-C', meters_out: 25, weight_out_kg: 5 },
      { virgin_qr_code: 'QR-D', meters_out: 25, weight_out_kg: 5 },
    ], input_meters: 100,
  }), { code: 'OUTPUT_COUNT_NOT_ALLOWED' });
});

test('uses a stable request hash and replays only the same authenticated operation', () => {
  const outputs = [{ virgin_qr_code: 'qr-a', meters_out: 100, weight_out_kg: 24 }];
  const hash = hashTransformationRequest({ specification_id: 4, outputs, scrap_meters: 0 });
  assert.equal(hash, hashTransformationRequest({ specification_id: 4, outputs, scrap_meters: 0 }));
  assert.notEqual(hash, hashTransformationRequest({ specification_id: 4, outputs: [{ ...outputs[0], meters_out: 99 }] }));
  assert.notEqual(hash, hashTransformationRequest({ roll_id: 9, input_qr_code: 'INPUT-A', specification_id: 4, outputs }));
  assert.notEqual(hashTransformationRequest({ roll_id: 9, input_qr_code: 'INPUT-A', specification_id: 4, outputs }), hashTransformationRequest({ roll_id: 9, input_qr_code: 'INPUT-B', specification_id: 4, outputs }));
  const stages = [{ action: 'TRANSFORMADO', idempotency_key: 'key-1', idempotency_payload_hash: hash, operator_id: 7, idempotent_result: { success: true } }];
  assert.equal(idempotentResult(stages, 'key-1', hash, 7).idempotent_replay, true);
  assert.throws(() => idempotentResult(stages, 'key-1', hash, 8), { code: 'IDEMPOTENCY_KEY_OWNER_MISMATCH' });
  assert.throws(() => idempotentResult(stages, 'key-1', 'different', 7), { code: 'IDEMPOTENCY_KEY_REUSED' });
});
test('scopes retry keys to the source roll and rejects reusing the key after a different stage', () => {
  const history = [{ action: 'TRANSFORMADO', idempotency_key: 'key-1', previous_qr: 'INPUT-A', new_qr_code: 'OUTPUT-A' }];
  assert.equal(idempotencyInputQr(history, 'key-1', 'OUTPUT-A'), 'INPUT-A');
  assert.throws(() => idempotencyInputQr(history, 'key-1', 'OTHER-OUTPUT'), { code: 'IDEMPOTENCY_KEY_REUSED' });
});
test('replay responses hide cost fields when the authenticated role no longer has cost access', () => {
  const stored = { new_transformed_cost: 42, consumed_materials: [{ material_id: 1, material_cost: 9, consumed_kg: 2 }] };
  const safe = applyCostVisibility(stored, false);
  assert.equal(safe.new_transformed_cost, null);
  assert.equal(safe.consumed_materials[0].material_cost, null);
  assert.equal(safe.consumed_materials[0].consumed_kg, 2);
  assert.equal(stored.new_transformed_cost, 42);
  assert.equal(stored.consumed_materials[0].material_cost, 9);
  assert.equal(applyCostVisibility(stored, true), stored);
});
test('allocates rounded quantities exactly across proportional output weights', () => {
  const allocated = allocateQuantityByWeights(2.003, [60, 40]);
  assert.deepEqual(allocated, [1.202, 0.801]);
  assert.equal(allocated.reduce((sum, value) => sum + value, 0), 2.003);
  assert.deepEqual(allocateQuantityByWeights(0.001, [1, 1, 1]), [0.001, 0, 0]);
  assert.throws(() => allocateQuantityByWeights(1, [0, 0]), { code: 'ALLOCATION_WEIGHTS_EMPTY' });
});
