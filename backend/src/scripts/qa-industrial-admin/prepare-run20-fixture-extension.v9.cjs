'use strict';

// Controlled V9 coordinator. Importing it performs no connection or write.
const fs = require('node:fs');
const path = require('node:path');
const adminDefault = require('./apply-admin');
const v3Default = require('./industrial-certification-baseline-extension.v3.cjs');
const v8Default = require('./industrial-run12-fixture-extension.v8.cjs');
const seedDefault = require('./industrial-certification-baseline-extension.v2.seed.cjs');
const run20v2 = require('./run20-source-fixture-contract.v2.cjs');
const run20v9 = require('./industrial-run20-fixture-extension.v9.cjs');
const runner = require('./run20-guarded-source-runner.v1.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const { assertLiveV8 } = require('../../../../e2e/industrial/industrial-global-setup.v8.cjs');
const { guards } = require('./prepare-run16-global-approver.v4.cjs');

const MACHINE_QUEUE_SQL = `SELECT 'extruders' AS source,id,code,status,is_active FROM public.extruders ORDER BY id
  UNION ALL SELECT 'queues',q.id,q.status::text,q.extruder_id::text,q.process_preparation_id::text FROM public.extruder_queues q ORDER BY 1,2`;

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function stableHash(value) { return require('node:crypto').createHash('sha256').update(v3Default.canonicalJson(value)).digest('hex'); }
function machineQueueSnapshot(rows) { return Object.freeze({ readOnly: true, writesAllowed: false,
  sha256: stableHash(rows), rows }); }

function makeVerifiers({ admin = adminDefault, v3 = v3Default, seed = seedDefault,
  liveV8 = assertLiveV8, guardCheck = guards, masterTables = MASTER_DATA_TABLES,
  parentV8, env, baseline, fixturePlan, machineSnapshot = machineQueueSnapshot }) {
  const f = fixturePlan?.fixtureValues;
  if (!f?.sourceRoll || !f?.recipeWip || !f?.specification || !parentV8?.document?.inserted?.looms?.[0]) {
    fail('RUN20_VERIFIER_PLAN_INVALID', 'Sealed RUN-20 fixture and V8 loom references are required by the transaction verifiers.');
  }
  async function capture(client) {
    await admin.assertTarget(client, env);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: false });
    const live = await liveV8(client, env, parentV8);
    await guardCheck(client);
    const snap = await seed.snapshot(client, baseline);
    const machineRows = await client.query(MACHINE_QUEUE_SQL);
    return { live, snap, guards: 60, machineQueue: machineSnapshot(machineRows.rows) };
  }
  async function before(client) {
    const captureResult = await capture(client);
    const parentOperational = parentV8.document.after.operationalV3;
    const parentHistorical = parentV8.document.after.historicalV2;
    if (v3.canonicalJson(captureResult.snap.operationalV3) !== v3.canonicalJson(parentOperational) ||
        captureResult.snap.historicalV2.globalMasterDataSha256 !== parentHistorical.globalMasterDataSha256 ||
        captureResult.snap.historicalV2.totalMasterRows !== parentHistorical.totalMasterRows) {
      fail('RUN20_BEFORE_FINGERPRINT', 'Live V8 fingerprints differ before DML.');
    }
    const activeSpecs = await client.query(runner.READS.activeLaminadoSpecifications);
    const activeLaminadoSpecificationCount = Number(activeSpecs.rows?.[0]?.count);
    if (activeLaminadoSpecificationCount !== 0) fail('RUN20_ACTIVE_SPECIFICATION_PRESENT',
      'RUN-20 cannot add an active specification while any active Laminado specification exists.');
    const collisions = await client.query(runner.READS.collisions, [f.recipeWip.materialFamilyCode, f.recipeWip.materialCatalogCode,
      f.recipeWip.materialInternalCode, [f.sourcePti.code, f.specification.outputPtiCode], f.inputBom.code,
      f.specification.code, f.sourceRoll.sourceRef]);
    if (collisions.rowCount !== 0) fail('RUN20_NATURAL_KEY_COLLISION', 'A RUN-20 natural key already exists at the transaction boundary.');
    const loomExpected = parentV8.document.inserted.looms[0];
    const loomResult = await client.query(runner.READS.loom, [loomExpected.id]);
    if (loomResult.rowCount !== 1) fail('RUN20_LOOM_NOT_IDLE', 'The exact sealed RUN-20 loom is missing at the transaction boundary.');
    const loom = loomResult.rows[0];
    const [activeRuns, openQueues, existingRolls] = await Promise.all([
      client.query(runner.READS.loomRuns, [loom.id]), client.query(runner.READS.loomQueues, [loom.id]),
      client.query(runner.READS.loomRolls, [loom.id]),
    ]);
    if (loom.code !== loomExpected.code || loom.is_active !== true || loom.status !== 'DISPONIBLE' ||
        Number(loom.current_wip_kg) !== 0 || Number(loom.current_spools_count) !== 0 || Number(loom.total_rolls_produced) !== 0 ||
        loom.active_warp_rack_id != null || loom.active_weft_rack_id != null ||
        Number(loom.current_bom_id) !== Number(parentV8.document.inserted.production_boms?.[0]?.id) ||
        Number(activeRuns.rows?.[0]?.count) !== 0 || Number(openQueues.rows?.[0]?.count) !== 0 || Number(existingRolls.rows?.[0]?.count) !== 0) {
      fail('RUN20_LOOM_NOT_IDLE', 'The exact sealed TEST_ONLY loom must still be idle before RUN-20 fixture inserts.');
    }
    return Object.freeze({ exactTarget: true, guards: 60, fingerprintMatchesParent: true,
      machineQueueSnapshotUnchanged: true, machineQueueSnapshot: captureResult.machineQueue,
      testOnlyLoomIdle: true, collisionsClear: true, activeLaminadoSpecificationCount,
      capture: captureResult });
  }
  async function after(client, beforeResult, insertedRows) {
    await admin.assertTarget(client, env);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    await guardCheck(client);
    const snap = await seed.snapshot(client, baseline);
    const machineRows = await client.query(MACHINE_QUEUE_SQL);
    const queueAfter = machineSnapshot(machineRows.rows);
    if (queueAfter.sha256 !== beforeResult.capture.machineQueue.sha256) fail('RUN20_MACHINE_QUEUE_CHANGED', 'Machine/queue snapshot changed.');
    const expectedTables = run20v9.TABLE_DELTAS;
    const insertedByTable = new Map();
    for (const entry of insertedRows) {
      if (!insertedByTable.has(entry.table)) insertedByTable.set(entry.table, []);
      insertedByTable.get(entry.table).push(entry.returningRow);
    }
    const beforeSnap = beforeResult.capture.snap;
    const deltas = {};
    for (const { table: tableName } of masterTables) {
      const contract = masterTables.find((item) => item.table === tableName);
      const historicalBefore = beforeSnap.historicalV2.tables.find((item) => item.table === tableName);
      const historicalAfter = snap.historicalV2.tables.find((item) => item.table === tableName);
      const operationalBefore = beforeSnap.operationalV3.tables.find((item) => item.table === tableName);
      const operationalAfter = snap.operationalV3.tables.find((item) => item.table === tableName);
      if (!contract || !historicalBefore || !historicalAfter || !operationalBefore || !operationalAfter) {
        fail('RUN20_DELTA_CONTRACT', `Missing V9 fingerprint table ${tableName}.`);
      }
      const rows = insertedByTable.get(tableName) || [];
      const historicalColumns = historicalBefore.protectedColumns;
      const operationalColumns = contract.immutableCols || contract.protectedColumns;
      if (!Array.isArray(historicalColumns) || !Array.isArray(operationalColumns)) fail('RUN20_DELTA_CONTRACT', `Missing V9 fingerprint columns ${tableName}.`);
      const expectedHistorical = rows.map((row) => v3.hashTableProjection(row, historicalColumns)).sort();
      const expectedOperational = rows.map((row) => v3.hashTableProjection(row, operationalColumns)).sort();
      const actualHistorical = v3.subtractMultiset(historicalAfter.rowHashes, historicalBefore.rowHashes, `RUN20.historical.${tableName}`);
      const actualOperational = v3.subtractMultiset(operationalAfter.rowHashes, operationalBefore.rowHashes, `RUN20.operational.${tableName}`);
      const expectedDelta = expectedTables[tableName] || 0;
      if (rows.length !== expectedDelta || historicalAfter.rowCount !== historicalBefore.rowCount + expectedDelta ||
          operationalAfter.rowCount !== operationalBefore.rowCount + expectedDelta ||
          v3.canonicalJson(actualHistorical) !== v3.canonicalJson(expectedHistorical) ||
          v3.canonicalJson(actualOperational) !== v3.canonicalJson(expectedOperational) ||
          (!expectedDelta && (historicalAfter.sha256 !== historicalBefore.sha256 || operationalAfter.sha256 !== operationalBefore.sha256))) {
        fail('RUN20_DELTA_MISMATCH', `Unexpected historical or operational fingerprint delta for ${tableName}.`);
      }
      deltas[tableName] = rows.length;
    }
    const expectedRows = Object.values(expectedTables).reduce((sum, count) => sum + count, 0);
    if (snap.operationalV3.totalMasterRows !== beforeSnap.operationalV3.totalMasterRows + expectedRows ||
        snap.historicalV2.totalMasterRows !== beforeSnap.historicalV2.totalMasterRows + expectedRows ||
        snap.historicalV2.totalMasterRows < baseline.rowCount) fail('RUN20_FINGERPRINT_MISMATCH', 'Historical and operational projections must contain the exact eight-row transition while preserving the pinned historical baseline.');
    return Object.freeze({ exactExpectedDeltas: true, historicalBaselineUnchanged: true, guards: 60,
      machineQueueSnapshotUnchanged: true, operationalDeltaMatchesReturning: true,
      operationalFingerprint: snap.operationalV3, historicalFingerprint: snap.historicalV2,
      machineQueueSnapshotAfter: queueAfter, tableDeltas: Object.freeze(deltas) });
  }
  return Object.freeze({ before, after });
}

async function prepare({ client, env, parentV8, fixturePlan, pinnedBaseline, qrArtifact, verifyQrArtifact }) {
  if (!qrArtifact || typeof verifyQrArtifact !== 'function') fail('RUN20_QR_SEAL_REQUIRED', 'Official sealed TEST_ONLY QR artifact and verifier are required.');
  const verifiedQr = verifyQrArtifact(qrArtifact);
  if (!verifiedQr || verifiedQr.fixtureQrRef !== fixturePlan.fixtureValues.sourceRoll.qrRef ||
      !Number.isSafeInteger(Number(verifiedQr.qrCodeId)) || typeof verifiedQr.qrCode !== 'string' ||
      verifiedQr.testOnly !== true || verifiedQr.officiallyIssued !== true || qrArtifact?.runId !== 'RUN-20' ||
      qrArtifact?.planSha256 !== fixturePlan.planSha256 || qrArtifact?.batches?.sourceRoll?.area !== 'TELARES') {
    fail('RUN20_QR_SEAL_INVALID', 'Official QR seal does not identify the planned virgin source QR.');
  }
  const baseline = run20v2.assertPinnedBaselineReference(pinnedBaseline);
  const readback = { source: 'READ_ONLY_SCHEMA_AND_ROW_CHECK', ...TARGET_IDENTITY,
    instanceId: env.DB_TEST_INSTANCE_ID,
    operationalFingerprint: run20v2.V8_OPERATIONAL.sha256, fingerprintMatchesParent: true,
    historicalRowCount: baseline.rowCount, historicalSha256: baseline.sha256, guardsActive: true, guardCount: 60,
    activeLaminadoSpecificationCount: 0, activeQueueOrMachineWritesAllowed: false,
    machineQueueSnapshot: { readOnly: true, writesAllowed: false, noWritesPlanned: true, sha256: 'a'.repeat(64) },
    machineQueueSnapshotAfter: { sha256: 'a'.repeat(64) } };
  const prerequisites = await runner.resolvePrerequisites(client, { plan: { readOnlyReadback: readback }, parentV8,
    fixture: fixturePlan, qrArtifact });
  if (Number(prerequisites.sourceQr.id) !== Number(verifiedQr.qrCodeId) ||
      prerequisites.sourceQr.qr_code !== verifiedQr.qrCode) fail('RUN20_QR_READBACK_MISMATCH', 'QR helper seal differs from live SELECT readback.');
  const verifiers = makeVerifiers({ parentV8, env, baseline: pinnedBaseline.baseline, fixturePlan });
  return runner.insertRun20TenRows(client, { fixturePlan, parentV8, prerequisites,
    verifyBefore: verifiers.before, verifyAfter: verifiers.after });
}

module.exports = { MACHINE_QUEUE_SQL, machineQueueSnapshot, makeVerifiers, prepare };
