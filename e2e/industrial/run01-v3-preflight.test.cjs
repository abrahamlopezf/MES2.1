'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v2 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const { inspectRun01V3 } = require('./run01-v3-preflight.cjs');

function fixture() {
  const instanceId = '12345678-1234-4234-8234-123456789abc';
  const catalog = v2.buildFixtureCatalog('00000000-0000-4000-8000-000000000001');
  const parent = { chainVersion: 2, fileSha256: 'a'.repeat(64), document: { extensionEvidence: {
    fixtureCatalog: catalog, catalogScope: { insertedRecordIds: { materialIds: [1,2,3,4,5,6], formulaIds: [7], ptiProductIds: [8], bomId: 9 },
      run01: { status: 'FIXTURE_ONLY_NOT_EXECUTED', formulaId: 7, ptiProductId: 8, bomId: 9 } } } } };
  return { instanceId, chain: { chainVersion: 3, version: 3, fileSha256: 'b'.repeat(64), parent, document: {
    status: 'SEALED', target: { instanceId, database: 'sistema_enterprise_qa_industrial_disposable', host: '127.0.0.1', port: 5432,
      marker: 'traceflow-qa-industrial-disposable-v1' },
    extensionEvidence: { guards: { before: 60, after: 60 } }, parentSeal: { fileSha256: parent.fileSha256 } } } };
}

test('v2 parent catalog exposes color incompatibility and does not authorize RUN01 writes', () => {
  const { chain, instanceId } = fixture();
  const result = inspectRun01V3(chain, instanceId);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.writes, false);
  assert.equal(result.formulaOutputColor, null);
  assert.ok(result.blockers.includes('FORMULA_PTI_COLOR_NOT_RESOLVABLE'));
  assert.equal(result.ptiNetUnitWeightKg, 0.9);
});

test('rejects mismatched target, guard count or parent chain', () => {
  const { chain, instanceId } = fixture();
  assert.throws(() => inspectRun01V3(chain, 'wrong'), /verified v3/);
  chain.document.extensionEvidence.guards.after = 59;
  assert.throws(() => inspectRun01V3(chain, instanceId), /verified v3/);
});
