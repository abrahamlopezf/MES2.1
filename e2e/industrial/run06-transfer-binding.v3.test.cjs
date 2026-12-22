'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { buildBinding, assertBinding, assertFreshRun06Materials } = require('./run06-transfer-binding.v3.cjs');

function fixture() {
  const instanceId = '12345678-1234-4234-8234-123456789abc';
  const namespace = 'TFQA-ORCH-V1-TEST-RUNS-06-07';
  const s = { status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: namespace, formulaId: 13, formulaCode: 'F-TESTONLY-C',
    ptiProductId: 23, sourceExtruderId: 2, destinationExtruderId: 4, sourceExtruderCode: 'EXT-02', destinationExtruderCode: 'EXT-04' };
  const chain = { chainVersion: 3, version: 3, fileSha256: 'a'.repeat(64), document: { status: 'SEALED', target: { instanceId },
    finalOperatingFingerprint: { globalMasterDataSha256: 'b'.repeat(64) }, extensionEvidence: {
      guards: { before: 60, after: 60 }, fixtureCatalog: { run06: {} }, scenarios: { run06: s }, insertedRecordIds: { formulaIds: [11,12,13,14] } } } };
  const queue = { id: 31, formula_id: 13, formula: { code: s.formulaCode, extruder_assignment_mode: 'FIXED', allowed_extruders: [2,4] },
    status: 'EN_ESPERA', shift_session_id: 9, output_pti_product_id: 23, output_pti_color: 'AZUL', process_preparation_id: 41,
    container_remaining_quantity_kg: 500, consumption_order_qr_id: 'EXT-00001', allowed_actions: ['TRANSFER_CONTAINER'] };
  return { chain, instanceId, target: { ...TARGET_IDENTITY, instanceId }, session: { id: 9, status: 'ABIERTO' },
    queueGroups: [{ machine: { id: 2, code: 'EXT-02', status: 'ACTIVE', is_active: true }, active: { id: 30, status: 'ACTIVA', consumption_order_qr_id: 'EXT-00000' }, waiting: [queue] },
      { machine: { id: 4, code: 'EXT-04', status: 'ACTIVE', is_active: true }, waiting: [] }],
    batch: { id: 51, assigned_area: { code: 'EXTRUSION' }, notes: `TEST_ONLY ${namespace} RUN-06`, tokens: [{ qrCodeId: 61, industrialCode: 'EXT-00001' }] },
    balance: { batch_size_kg: 500, remaining_mixture_kg: 500, good_output_kg: 0, total_scrap_kg: 0 } };
}

test('binds exact v3 fixture and actual generated QR without requiring a fabricated prefix', () => {
  const input = fixture();
  const result = buildBinding(input);
  assert.equal(result.references.mixtureQr, 'EXT-00001');
  assert.equal(assertBinding(result, input.chain, input.instanceId), result);
  result.references.queueId++;
  assert.throws(() => assertBinding(result, input.chain, input.instanceId), /seal mismatch/);
});

test('rejects changed guards, wrong batch provenance and consumed balances', () => {
  const guards = fixture(); guards.chain.document.extensionEvidence.guards.after = 59;
  assert.throws(() => buildBinding(guards), /seal required/);
  const batch = fixture(); batch.batch.notes = 'unscoped';
  assert.throws(() => buildBinding(batch), /not proven/);
  const balance = fixture(); balance.balance.remaining_mixture_kg = 499;
  assert.throws(() => buildBinding(balance), /not proven/);
});

test('new RUN-06 mixture stays waiting for transfer without activating or displacing other work', () => {
  for (const mutate of [x=>x.queueGroups[0].waiting[0].status='ACTIVA',x=>x.queueGroups[0].waiting.push({id:99}),
    x=>x.queueGroups[1].active={id:99},x=>x.queueGroups[1].waiting.push({id:99}),
    x=>x.queueGroups[0].waiting[0].allowed_actions=[]]) {
    const x=fixture(); mutate(x); assert.throws(()=>buildBinding(x));
  }
});

test('fresh preparation refuses even an exhausted prior MIX or receipt lot', () => {
  const materials=Array.from({length:6},(_,i)=>({material:{id:i+1},lots:[],inventoryKg:0}));
  assert.equal(assertFreshRun06Materials(materials),true);
  materials[0].lots.push({folio:'MIX-EXT-123',is_active:false,available_amount:0});
  assert.throws(()=>assertFreshRun06Materials(materials),/prior MIX or receipt/);
  materials[0].lots=[]; materials[0].inventoryKg=250;
  assert.throws(()=>assertFreshRun06Materials(materials),/prior MIX or receipt/);
});
