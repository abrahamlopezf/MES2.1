'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { V2_JOURNAL_SHA256, verifyV2Events, verifyV2NoMixDispatch, assertExistingQrBatches } = require('./run12-v8-recovery-contract.v3.cjs');

const namespace = 'TEST_ONLY:TF-RUN-12-C64A5A6A-F26B-4B95-A0FB-4964C9A69894';
const opKey = 'C64A5A6A-F26B-4B95-A0FB-4964C9A69894';
const expected = { namespace, operationKey: opKey, v8ChainSha256: 'a'.repeat(64), v6ChainSha256: 'b'.repeat(64),
  instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763', odcUuid: '2515823e-5707-43d9-afbc-2ba411b70090' };
function events() {
  const qrA = 'EXT-00000022', qrB = 'EXT-00000023';
  const rows = [
    { event: 'RECOVERY_PREFLIGHT', runId: 'RUN-12', namespace, operationKey: opKey,
      v8ChainSha256: expected.v8ChainSha256, v6ChainSha256: expected.v6ChainSha256,
      instanceId: expected.instanceId, guards: 60 },
    { event: 'RECOVERY_LIVE_STATE_VERIFIED', orderUuid: expected.odcUuid, status: 'SURTIDA', receiptCount: 6, guards: 60 },
  ];
  for (const [i, code] of [qrA, qrB].entries()) {
    const label = i === 0 ? 'mix container' : 'PTI racks';
    const batchId = 22 + i;
    rows.push({ event: 'QR_BATCH_DISPATCH_ARMED', runId: 'RUN-12', namespace, area: 'EXTRUSION', quantity: 1,
      payload: { area_code: 'EXTRUSION', quantity: 1, notes: `[${namespace}] TEST_ONLY RUN-12 ${label}` } },
    { event: 'QR_BATCH_RESPONSE', status: 201, batchId },
    { event: 'QR_BATCH_READBACK_VERIFIED', runId: 'RUN-12', batchId, codes: [code] });
  }
  rows.push({ event: 'RECOVERY_MIX_BEGIN', runId: 'RUN-12', formulaId: 80, containerQr: qrA },
    { event: 'RECOVERY_INCOMPLETE_NO_RETRY', code: 'FAILED' },
    { event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60, v8ChainSha256: expected.v8ChainSha256 });
  return rows;
}

test('v2 failure is safe to continue only with its exact pre-MIX event sequence', () => {
  const proof = verifyV2Events(events(), expected);
  assert.equal(proof.batches[0].id, 22);
  assert.equal(proof.batches[1].id, 23);
  assert.equal(proof.batches[0].code, 'EXT-00000022');
  assert.equal(proof.batches[1].code, 'EXT-00000023');
  for (const alter of [
    rows => { rows[5].payload.notes = 'OTHER'; },
    rows => { rows[6].batchId = 99; },
    rows => { rows.splice(6, 0, { event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX' }); },
    rows => { rows[8].event = 'RECOVERY_MIX_PERSISTED'; },
    rows => { rows[4].codes[0] = rows[7].codes[0]; },
  ]) {
    const changed = structuredClone(events());
    alter(changed);
    assert.throws(() => verifyV2Events(changed, expected));
  }
});

test('v2 continuation requires the exact fixed hash and matching sidecar', () => {
  assert.match(V2_JOURNAL_SHA256, /^[a-f0-9]{64}$/);
  assert.throws(() => verifyV2NoMixDispatch({ raw: Buffer.from('different'), sidecar: V2_JOURNAL_SHA256, expected }));
  assert.throws(() => verifyV2NoMixDispatch({ raw: Buffer.from('different'), sidecar: 'bad', expected }));
});

function readbacks(proof = verifyV2Events(events(), expected)) {
  const batches = proof.batches.map(row => ({ id: row.id, notes: row.notes, quantity: 1,
    assigned_area: { id: 3, code: 'EXTRUSION' } }));
  const tokens = proof.batches.map(row => ({ batch_id: row.id, qr_code: row.code,
    batch_assigned_area_id: 3, status: 'UNASSIGNED', is_active: true }));
  return { proof, batches, tokens, areas: [{ id: 3, code: 'EXTRUSION', is_active: true }] };
}

test('existing QR batches 22 and 23 can be reused only with exact unused readbacks', () => {
  const input = readbacks();
  const result = assertExistingQrBatches({ batchRows: input.batches, availableCodeRows: input.tokens,
    areaRows: input.areas, proof: input.proof, namespace });
  assert.equal(result.containerQr, 'EXT-00000022');
  assert.equal(result.rackQr, 'EXT-00000023');
  for (const alter of [
    rows => { rows.batches[0].notes = 'OTHER'; },
    rows => { rows.tokens[1].status = 'ASSIGNED'; },
    rows => { rows.tokens[0].qr_code = 'OTHER'; },
    rows => { rows.tokens[1].is_active = false; },
    rows => { rows.areas[0].code = 'ALMACEN'; },
  ]) {
    const changed = structuredClone(input); alter(changed);
    assert.throws(() => assertExistingQrBatches({ batchRows: changed.batches, availableCodeRows: changed.tokens,
      areaRows: changed.areas, proof: changed.proof, namespace }));
  }
});
