'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMixPlan, apiResponseData } = require('./run12-13-mix-preparation.v1.cjs');

function chain() {
  return { chainVersion: 3, version: 3, document: { status: 'SEALED', extensionEvidence: {
    guards: { before: 60, after: 60 }, scenarios: { run07: {
      status: 'FIXTURE_ONLY_NOT_EXECUTED', fixtureNamespace: 'TEST_ONLY_FIXTURE', executionKey: 'KEY',
      extruderCode: 'EXT-02', extruderId: 2, references: { materialIds: [1, 2, 3, 4, 5, 6] },
      source: { formulaId: 11, ptiProductId: 21, color: 'AZUL', batchSizeKg: 250, containerCount: 1 },
      target: { formulaId: 12, ptiProductId: 22, color: 'VERDE', batchSizeKg: 250, containerCount: 1 },
    } },
  } } };
}

test('RUN-12 and RUN-13 select distinct sealed formulas and preparation namespaces', () => {
  const a = resolveMixPlan(chain(), 'RUN-12');
  const b = resolveMixPlan(chain(), 'RUN-13');
  assert.equal(a.source.formulaId, 11);
  assert.equal(b.source.formulaId, 12);
  assert.notEqual(a.source.ptiProductId, b.source.ptiProductId);
  assert.notEqual(a.fixtureNamespace, b.fixtureNamespace);
  assert.deepEqual(a.references.materialIds, [1, 2, 3, 4, 5, 6]);
});

test('plans reject missing guards, duplicated materials and unsupported scenarios', () => {
  const invalid = chain();
  invalid.document.extensionEvidence.guards.after = 59;
  assert.throws(() => resolveMixPlan(invalid, 'RUN-12'), { code: 'MIXPREP_CHAIN_INVALID' });
  const duplicate = chain();
  duplicate.document.extensionEvidence.scenarios.run07.references.materialIds[5] = 1;
  assert.throws(() => resolveMixPlan(duplicate, 'RUN-13'), { code: 'MIXPREP_SCENARIO_INVALID' });
  assert.throws(() => resolveMixPlan(chain(), 'RUN-14'), { code: 'MIXPREP_CHAIN_INVALID' });
});

test('traceability scan reads its result from message and rejects an absent result', () => {
  const result = { traceable_item: { id: 42 } };
  assert.equal(apiResponseData('/api/traceability/scan/QR', { message: result, data: 'QR consultado correctamente.' }), result);
  assert.throws(() => apiResponseData('/api/traceability/scan/QR', { data: 'missing' }), { code: 'MIXPREP_TRACE_RESPONSE_INVALID' });
  assert.equal(apiResponseData('/api/extrusion/queue', { data: [1] })[0], 1);
});
