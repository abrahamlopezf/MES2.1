'use strict';

// Read-only gate contract for binding the synthetic source roll to the already
// sealed RUN-20 TEST_ONLY loom. No database access occurs in this module.
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');

const EXPECTED = Object.freeze({ database: 'sistema_enterprise_qa_industrial_disposable',
  instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763', marker: 'traceflow-qa-industrial-disposable-v1',
  runtimeRole: 'traceflow_test_disposable_app', ownerRole: 'traceflow_test_disposable_migrator',
  operationalFingerprint: '4c717f04a7e6e2a46d001812a7a23a401b185a90a10a2224f5fd98d1a2cb53bc',
  historicalRows: 187, historicalFingerprint: '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d', guards: 60 });

function blocked(code, message) { throw Object.assign(new Error(message), { code }); }

function assertRun20ReadOnlyPreflight(readback, parentV8) {
  const target = readback?.target;
  const targetMatches = target && Object.entries(TARGET_IDENTITY).every(([k, v]) => target[k] === v) &&
    target.instanceId === EXPECTED.instanceId && target.owner === EXPECTED.ownerRole;
  if (readback?.source !== 'READ_ONLY_SCHEMA_AND_ROW_CHECK' || readback?.readOnly !== true ||
      readback?.writesAllowed !== false || !targetMatches) {
    blocked('RUN20_TARGET_GATE', 'Exact authorized QA identity and read-only proof required before fixture insertion.');
  }
  if (readback.historical?.rowCount !== EXPECTED.historicalRows ||
      String(readback.historical?.sha256 || '').toLowerCase() !== EXPECTED.historicalFingerprint ||
      readback.operational?.rowCount !== 2216 ||
      String(readback.operational?.sha256 || '').toLowerCase() !== EXPECTED.operationalFingerprint ||
      readback.fingerprintMatchesParent !== true || readback.guards?.active !== true ||
      readback.guards?.count !== EXPECTED.guards) {
    blocked('RUN20_PROTECTION_GATE', 'Historical/operational seals and all 60 active guards must match before insert.');
  }
  const loom = readback.testOnlyLoom;
  const parentLoom = parentV8?.document?.inserted?.looms?.[0];
  if (!parentLoom || loom?.id !== parentLoom.id || loom?.code !== parentLoom.code ||
      !String(loom?.code || '').startsWith('TEST_ONLY_V8_LOOM_') || loom?.is_active !== true ||
      loom?.status !== 'DISPONIBLE' || Number(loom?.current_wip_kg) !== 0 ||
      Number(loom?.current_spools_count) !== 0 || Number(loom?.total_rolls_produced) !== 0 ||
      loom?.active_warp_rack_id != null || loom?.active_weft_rack_id != null ||
      Number(loom?.current_bom_id) !== Number(parentV8.document.inserted.production_boms?.[0]?.id) ||
      readback.loomActiveRunCount !== 0 || readback.loomOpenQueueCount !== 0 ||
      readback.loomExistingRollCount !== 0 || readback.testOnlyLoomReadOnly !== true) {
    blocked('RUN20_LOOM_NOT_IDLE', 'The exact sealed TEST_ONLY loom must be idle and verified by read-only queries; no loom update is permitted.');
  }
  const before = readback.machineQueueSnapshotBefore;
  const after = readback.machineQueueSnapshotAfter;
  if (before?.readOnly !== true || before?.writesAllowed !== false ||
      after?.readOnly !== true || after?.writesAllowed !== false ||
      !/^[a-f0-9]{64}$/i.test(String(before?.sha256 || '')) || before.sha256 !== after.sha256) {
    blocked('RUN20_MACHINE_QUEUE_SNAPSHOT', 'Machine and queue snapshots must be read-only and unchanged.');
  }
  return Object.freeze({ eligibleForInsertPreflight: true, database: EXPECTED.database,
    instanceId: EXPECTED.instanceId, loomId: loom.id, loomCode: loom.code,
    operationalFingerprint: EXPECTED.operationalFingerprint,
    historicalFingerprint: EXPECTED.historicalFingerprint, guardCount: EXPECTED.guards,
    machineQueueSnapshotSha256: before.sha256, noLoomWrites: true });
}

module.exports = { EXPECTED, assertRun20ReadOnlyPreflight };
