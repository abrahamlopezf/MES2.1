'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v4 = require('./industrial-role-baseline-extension.v4.cjs');
const { provision, assertSnapshot } = require('./prepare-run16-global-approver.v4.cjs');

function snapshots() {
  const role = { id: 900, ...v4.ROLE, deleted_at: null };
  const make = (version) => ({ fingerprintVersion: version, database: TARGET_IDENTITY.database, host: TARGET_IDENTITY.host,
    port: TARGET_IDENTITY.port, masterTablesEvaluated: MASTER_DATA_TABLES.length, totalMasterRows: 0,
    globalMasterDataSha256: 'a'.repeat(64), tables: MASTER_DATA_TABLES.map(({ table, immutableCols }) => ({
      table, protectedColumns: immutableCols, rowCount: 0, sha256: 'b'.repeat(64), rowHashes: [],
    })) });
  const before = { historicalV2: make(2), operationalV3: make(3) };
  const after = structuredClone(before);
  for (const snapshot of Object.values(after)) {
    const table = snapshot.tables.find((t) => t.table === 'roles');
    table.rowHashes = [v3.hashTableProjection(role, table.protectedColumns)];
    table.rowCount = 1; table.sha256 = 'c'.repeat(64); snapshot.totalMasterRows = 1;
    snapshot.globalMasterDataSha256 = 'd'.repeat(64);
  }
  return { role, before, after };
}

test('v4 accepts exactly one canonical global role and preserves every existing row', () => {
  const { role, before, after } = snapshots();
  const delta = v4.assertTransition(before, after, role);
  assert.equal(delta.roles, 1);
  assert.equal(Object.values(delta).reduce((a, b) => a + b, 0), 1);
  after.operationalV3.tables[0].rowHashes.push('e'.repeat(64));
  after.operationalV3.tables[0].rowCount++;
  after.operationalV3.totalMasterRows++;
  assert.throws(() => v4.assertTransition(before, after, role));
});

test('v4 rejects altered role and tampered seal or parent', () => {
  const { role, before, after } = snapshots();
  assert.throws(() => v4.assertTransition(before, after, { ...role, area_id: 1 }));
  const parent = { fileSha256: '1'.repeat(64), finalOperatingFingerprint: before.operationalV3,
    document: { extensionEvidence: { historicalV2: { after: before.historicalV2 } } } };
  const instanceId = '00000000-0000-4000-8000-000000000017';
  const doc = v4.seal({ format: 'traceflow-industrial-role-extension', version: 4, status: 'SEALED',
    parentFileSha256: parent.fileSha256, target: { ...TARGET_IDENTITY, instanceId }, role,
    account: { id: 901, roleId: role.id, username: v4.USERNAME, email: v4.EMAIL, testOnly: true },
    before, after, guards: { before: 60, after: 60 }, transaction: { insertOnly: true, permissionLinksInserted: 0, existingRowsChanged: false } });
  assert.equal(v4.assertDocument(doc, parent, instanceId), true);
  assert.throws(() => v4.assertDocument({ ...doc, guards: { before: 59, after: 60 } }, parent, instanceId));
  assert.throws(() => v4.assertDocument(doc, { ...parent, fileSha256: '2'.repeat(64) }, instanceId));
  assert.throws(() => assertSnapshot(before, after));
});

test('provision requires explicit commit before any connection', async () => {
  await assert.rejects(() => provision(), /Explicit --commit/);
});
