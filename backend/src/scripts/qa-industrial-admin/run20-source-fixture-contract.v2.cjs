'use strict';

// Offline RUN-20 TEST_ONLY plan bound to the exact sealed QA V8 parent.
// Importing this contract does not connect to PostgreSQL or write artifacts.
const crypto = require('node:crypto');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const fixtures = require('./industrial-scenario-fixtures.v1.cjs');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const transition = require('./verify-fingerprint-transition.js');
const { HISTORICAL_BASELINE_REFERENCE } = require('../master-data-fingerprint');

const FORMAT = 'traceflow-run20-source-fixture-contract';
const VERSION = 2;
const V8_PARENT_FILE_SHA256 = '40cc7002dfb2acab71ccc5cdaf0766512d3e8d55114b241c8e4b0474a7a8e1b3';
const V8_OPERATIONAL = Object.freeze({ rowCount: 2216, sha256: '4c717f04a7e6e2a46d001812a7a23a401b185a90a10a2224f5fd98d1a2cb53bc' });
const HISTORICAL = Object.freeze({ rowCount: 187, sha256: '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d' });
const V8_TRANSITION_SNAPSHOT = Object.freeze({ beforeRowCount: 2204, afterRowCount: 2216 });
const WEIGHT_PROVENANCE = 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING';
const SOURCE_FIXTURE_INSERTS = Object.freeze({
  viajero_rolls: Object.freeze(['qr_code','virgin_qr_code_id','roll_code','loom_id','bom_id','product_kind','meters','weight_kg','width_cm','grammage_g_per_m','route','current_stage','next_allowed_stage','stages_history','status','is_active']),
  traceable_items: Object.freeze(['qr_code_id','item_type','product_name','origin_area_id','current_area_id','quantity_initial','quantity_current','unit','status','reference_folio','metadata','notes','created_by']),
});
const HASH = /^[a-f0-9]{64}$/i;

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function hash(value) { return crypto.createHash('sha256').update(v3.canonicalJson(value)).digest('hex'); }

function loadPinnedBaselineReference(directory) {
  const pinned = transition.loadPinnedBaseline(directory || transition.getProtectedDirectory());
  return Object.freeze({ baseline: pinned.baseline, fileSha256: pinned.fileSha256 });
}

function assertPinnedBaselineReference(pinned) {
  const b = pinned?.baseline;
  if (pinned?.fileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256 ||
      b?.fingerprintVersion !== HISTORICAL_BASELINE_REFERENCE.fingerprintVersion ||
      b?.totalMasterRows !== HISTORICAL_BASELINE_REFERENCE.totalMasterRows ||
      b?.masterTablesEvaluated !== HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated ||
      b?.globalMasterDataSha256 !== HISTORICAL_BASELINE_REFERENCE.globalMasterDataSha256 ||
      b?.tables?.length !== HISTORICAL_BASELINE_REFERENCE.masterTablesEvaluated) {
    fail('RUN20_HISTORICAL_BASELINE_INVALID', 'Pinned historical baseline file identity and original 187-row fingerprint are required separately from V8 snapshots.');
  }
  try { v3.assertCompleteSnapshot(b, 'pinned historical baseline', 2); }
  catch { fail('RUN20_HISTORICAL_BASELINE_INVALID', 'Pinned historical baseline snapshot is incomplete.'); }
  return Object.freeze({ fileSha256: pinned.fileSha256, rowCount: b.totalMasterRows,
    sha256: b.globalMasterDataSha256, fingerprintVersion: b.fingerprintVersion,
    masterTablesEvaluated: b.masterTablesEvaluated });
}

function assertV8Parent(parentV8, expectedInstanceId) {
  const doc = parentV8?.document;
  const beforeHistorical = doc?.before?.historicalV2;
  const afterHistorical = doc?.after?.historicalV2;
  const beforeOperational = doc?.before?.operationalV3;
  const afterOperational = doc?.after?.operationalV3;
  if (!doc || parentV8.fileSha256 !== V8_PARENT_FILE_SHA256 || doc.format !== 'traceflow-run12-fixture-extension' ||
      doc.version !== 8 || doc.status !== 'SEALED' || !v3.verifyExtensionSeal(doc) ||
      !HASH.test(String(doc.artifactSeal?.payloadSha256 || '')) || !parentV8.parent?.document ||
      !HASH.test(String(parentV8.parent.fileSha256 || '')) || doc.parentFileSha256 !== parentV8.parent.fileSha256 ||
      doc.target?.instanceId !== expectedInstanceId || !Object.entries(TARGET_IDENTITY).every(([k, v]) => doc.target?.[k] === v) ||
      doc.guards?.before !== 60 || doc.guards?.after !== 60 || doc.transaction?.insertOnly !== true ||
      doc.transaction?.existingRowsChanged !== false) {
    fail('RUN20_V8_PARENT_INVALID', 'Exact sealed V8 parent, its V7 link, target identity, 60 guards and insert-only transition are required.');
  }
  try {
    v3.assertCompleteSnapshot(beforeHistorical, 'V8 historical baseline before', 2);
    v3.assertCompleteSnapshot(afterHistorical, 'V8 historical baseline after', 2);
    v3.assertCompleteSnapshot(beforeOperational, 'V8 operational fingerprint before', 3);
    v3.assertCompleteSnapshot(afterOperational, 'V8 operational fingerprint after', 3);
  } catch { fail('RUN20_V8_PARENT_INVALID', 'V8 parent fingerprint snapshots are incomplete.'); }
  if (beforeHistorical.totalMasterRows !== V8_TRANSITION_SNAPSHOT.beforeRowCount ||
      afterHistorical.totalMasterRows !== V8_TRANSITION_SNAPSHOT.afterRowCount ||
      beforeOperational.totalMasterRows !== V8_TRANSITION_SNAPSHOT.beforeRowCount ||
      afterOperational.totalMasterRows !== V8_TRANSITION_SNAPSHOT.afterRowCount ||
      afterOperational.globalMasterDataSha256 !== V8_OPERATIONAL.sha256 ||
      doc.catalog?.formulaCode !== doc.inserted?.formulas?.[0]?.code ||
      !/^F-EXT-CUSTOM-TESTONLY-V8-[A-F0-9]+$/i.test(String(doc.catalog?.formulaCode || '')) ||
      doc.inserted?.formulas?.[0]?.is_active !== true ||
      Number(doc.inserted?.formulas?.[0]?.id) <= 0 ||
      doc.catalog?.ptiCode !== doc.inserted?.pti_products?.[0]?.code ||
      doc.inserted?.pti_products?.[0]?.is_active !== true ||
      Number(doc.inserted?.pti_products?.[0]?.formula_id) !== Number(doc.inserted?.formulas?.[0]?.id) ||
      Number(doc.inserted?.pti_products?.[0]?.id) <= 0) {
    fail('RUN20_V8_PARENT_INVALID', 'V8 transition snapshots, operational fingerprint, or current TEST_ONLY formula/PTI references are invalid.');
  }
  return Object.freeze({ fileSha256: parentV8.fileSha256, payloadSha256: doc.artifactSeal.payloadSha256,
    target: Object.freeze({ ...doc.target }), operationalFingerprint: V8_OPERATIONAL,
    operationalFingerprintSnapshot: doc.after.operationalV3, historical: HISTORICAL });
}

function executionKeyFromV8Payload(payloadSha256) {
  if (!HASH.test(String(payloadSha256 || ''))) fail('RUN20_V8_PARENT_INVALID', 'V8 payload seal is missing.');
  return crypto.createHash('sha256').update(`RUN20-V9\n${payloadSha256}`).digest('hex').slice(0, 10).toUpperCase();
}

function buildPlan(parentV8, liveReadback, pinnedBaseline) {
  const parent = assertV8Parent(parentV8, liveReadback?.instanceId);
  const pinnedHistoricalBaseline = assertPinnedBaselineReference(pinnedBaseline);
  const executionKey = executionKeyFromV8Payload(parent.payloadSha256);
  const fixtureInput = fixtures.buildSyntheticFixtureInput('RUN-20', executionKey);
  fixtureInput.sourcePti.formulaRef = parentV8.document.catalog.formulaCode;
  fixtureInput.sourcePti.formulaIdRef = String(parentV8.document.inserted.formulas[0].id);
  fixtureInput.sourcePti.parentPtiCodeRef = parentV8.document.catalog.ptiCode;
  fixtureInput.sourcePti.parentPtiIdRef = String(parentV8.document.inserted.pti_products[0].id);
  const fixturePlan = fixtures.buildFixturePlan('RUN-20', executionKey, fixtureInput);
  const f = fixturePlan.fixtureValues;
  const exactTarget = Object.entries(TARGET_IDENTITY).every(([key, value]) => liveReadback?.[key] === value) &&
    liveReadback?.instanceId === parent.target.instanceId;
  const snapshot = liveReadback?.machineQueueSnapshot;
  const safeMachineQueueSnapshot = snapshot?.readOnly === true && snapshot?.writesAllowed === false &&
    snapshot?.noWritesPlanned === true && HASH.test(String(snapshot?.sha256 || '')) &&
    snapshot.sha256 === liveReadback?.machineQueueSnapshotAfter?.sha256;
  if (fixturePlan.status !== 'READY_FOR_TARGET_PREFLIGHT' || f?.testOnly !== true ||
      liveReadback?.source !== 'READ_ONLY_SCHEMA_AND_ROW_CHECK' || !exactTarget ||
      liveReadback?.operationalFingerprint !== V8_OPERATIONAL.sha256 || liveReadback?.fingerprintMatchesParent !== true ||
      liveReadback?.historicalRowCount !== pinnedHistoricalBaseline.rowCount || String(liveReadback?.historicalSha256 || '').toLowerCase() !== pinnedHistoricalBaseline.sha256 ||
      liveReadback?.guardsActive !== true || liveReadback?.guardCount !== 60 ||
      liveReadback?.activeLaminadoSpecificationCount !== 0 || !safeMachineQueueSnapshot ||
      liveReadback?.activeQueueOrMachineWritesAllowed !== false) {
    fail('RUN20_LIVE_READBACK_INVALID', 'RUN-20 v2 requires exact V8 target/fingerprint/baseline/guard readbacks and a read-only unchanged machine/queue snapshot.');
  }
  if (f.sourceRoll?.testOnly !== true || f.sourceRoll?.meters !== 100 || f.sourceRoll?.weightKg !== 20 || f.sourceRoll?.widthCm !== 150 ||
      f.specification?.maxOutputsPerInput !== 2 || f.specification?.standardOutputMeters !== 100 ||
      f.specification?.coatingGrammageGPerM2 !== 1 || f.recipeWip?.initialKg !== 0.15 ||
      f.outputs?.length !== 2 || f.outputs[0]?.metersOut !== 60 || f.outputs[0]?.weightKg !== 12.09 ||
      f.outputs[1]?.metersOut !== 40 || f.outputs[1]?.weightKg !== 8.06 ||
      f.sourceRoll.weightKg + f.recipeWip.initialKg !== f.outputs.reduce((sum, x) => sum + x.weightKg, 0) ||
      f.sourceRoll.measurementSource !== WEIGHT_PROVENANCE || f.sourcePti.weightProvenance !== WEIGHT_PROVENANCE ||
      f.sourcePti.formulaRef !== parentV8.document.catalog.formulaCode ||
      f.sourcePti.formulaIdRef !== String(parentV8.document.inserted.formulas[0].id) ||
      f.sourcePti.parentPtiCodeRef !== parentV8.document.catalog.ptiCode ||
      f.sourcePti.parentPtiIdRef !== String(parentV8.document.inserted.pti_products[0].id) ||
      f.specification.materials.some((row) => row.quantitySource !== WEIGHT_PROVENANCE) ||
      f.specification.coatingGrammageProvenance !== WEIGHT_PROVENANCE ||
      f.recipeWip.quantitySource !== WEIGHT_PROVENANCE ||
      f.outputs.some((row) => row.measurementProvenance !== WEIGHT_PROVENANCE) ||
      f.scrapMetersSource !== WEIGHT_PROVENANCE || f.scrapWeightProvenance !== WEIGHT_PROVENANCE) {
    fail('RUN20_SYNTHETIC_RECIPE_INVALID', 'RUN-20 fixture geometry, coating recipe, explicit synthetic measurements, or mass balance differs from the versioned plan.');
  }
  const body = {
    format: FORMAT, version: VERSION, status: 'PLAN_ONLY_NOT_EXECUTED', applied: false, databaseWrites: false,
    runId: 'RUN-20', target: parent.target, parentV8FileSha256: parent.fileSha256,
    parentV8PayloadSha256: parent.payloadSha256, operationalFingerprint: parent.operationalFingerprint,
    parentV8OperationalFingerprintSnapshot: parent.operationalFingerprintSnapshot,
    historicalBaseline: pinnedHistoricalBaseline,
    v8TransitionSnapshots: Object.freeze({ historicalBeforeRows: beforeHistoricalCount(parentV8),
      historicalAfterRows: afterHistoricalCount(parentV8), operationalBeforeRows: beforeOperationalCount(parentV8),
      operationalAfterRows: afterOperationalCount(parentV8), finalOperationalSha256: V8_OPERATIONAL.sha256 }),
    executionKey, fixtureId: fixturePlan.fixtureId, namespace: fixturePlan.namespace,
    fixtureValues: f, fixturePlanSha256: fixturePlan.planSha256,
    sourceRollMode: 'TEST_ONLY_SYNTHETIC_FIXTURE_NO_SOURCE_OPERATIONAL_ROLL',
    syntheticMeasurementProvenance: WEIGHT_PROVENANCE,
    insertOnly: true, updateDeleteTruncate: false, forbiddenTables: Object.freeze(['extruders','extruder_queues','looms']),
    sourceRollInsertAllowlist: SOURCE_FIXTURE_INSERTS,
    machineQueueSnapshot: Object.freeze({ ...snapshot }),
    workflowGenerated: Object.freeze(['QR identities through approved QR workflow',
      'CorteService.pickRoll creates the TRANSFERENCIA_AREA traceability movement and two official viajero_routing_logs; no manual movement/log rows are inserted',
      'Corte order/pickup through authorized UI', 'WIP receipt/fulfillment through approved workflows',
      'Laminado 1:N transform, output genealogy and retry through visible UI']),
    requiredEvidence: Object.freeze(['hash each inserted RETURNING row', 'exact expected per-table row deltas',
      'historical baseline and 60 guards before/after fixture inserts', 'unchanged machine/queue snapshot',
      'Corte pickup custody readback', 'Laminado persisted 1:N/readback/retry and full reconciliation']),
    certification: 'NOT_CERTIFIED_UNTIL_UI_EXECUTION_AND_PERSISTED_READBACKS',
  };
  return Object.freeze({ ...body, planSha256: hash(body) });
}

function assertPlan(plan) {
  const body = plan && Object.fromEntries(Object.entries(plan).filter(([key]) => key !== 'planSha256'));
  if (plan?.format !== FORMAT || plan.version !== VERSION || plan.status !== 'PLAN_ONLY_NOT_EXECUTED' ||
      plan.applied !== false || plan.databaseWrites !== false || plan.insertOnly !== true ||
      plan.updateDeleteTruncate !== false || plan.sourceRollMode !== 'TEST_ONLY_SYNTHETIC_FIXTURE_NO_SOURCE_OPERATIONAL_ROLL' ||
      plan.syntheticMeasurementProvenance !== WEIGHT_PROVENANCE ||
      plan.certification !== 'NOT_CERTIFIED_UNTIL_UI_EXECUTION_AND_PERSISTED_READBACKS' ||
      plan.operationalFingerprint?.rowCount !== V8_OPERATIONAL.rowCount || plan.operationalFingerprint?.sha256 !== V8_OPERATIONAL.sha256 ||
      plan.historicalBaseline?.fileSha256 !== HISTORICAL_BASELINE_REFERENCE.fileSha256 ||
      plan.historicalBaseline?.rowCount !== HISTORICAL.rowCount || plan.historicalBaseline?.sha256 !== HISTORICAL.sha256 ||
      plan.historicalBaseline?.fingerprintVersion !== HISTORICAL_BASELINE_REFERENCE.fingerprintVersion ||
      plan.v8TransitionSnapshots?.historicalBeforeRows !== V8_TRANSITION_SNAPSHOT.beforeRowCount ||
      plan.v8TransitionSnapshots?.historicalAfterRows !== V8_TRANSITION_SNAPSHOT.afterRowCount ||
      plan.v8TransitionSnapshots?.operationalBeforeRows !== V8_TRANSITION_SNAPSHOT.beforeRowCount ||
      plan.v8TransitionSnapshots?.operationalAfterRows !== V8_TRANSITION_SNAPSHOT.afterRowCount ||
      plan.v8TransitionSnapshots?.finalOperationalSha256 !== V8_OPERATIONAL.sha256 ||
      plan.fixtureValues?.sourceRoll?.measurementSource !== WEIGHT_PROVENANCE ||
      plan.fixtureValues?.sourcePti?.weightProvenance !== WEIGHT_PROVENANCE ||
      !/^F-EXT-CUSTOM-TESTONLY-V8-[A-F0-9]+$/i.test(String(plan.fixtureValues?.sourcePti?.formulaRef || '')) ||
      plan.fixtureValues?.specification?.materials?.some((row) => row.quantitySource !== WEIGHT_PROVENANCE) ||
      plan.fixtureValues?.specification?.coatingGrammageProvenance !== WEIGHT_PROVENANCE ||
      plan.fixtureValues?.recipeWip?.quantitySource !== WEIGHT_PROVENANCE ||
      plan.fixtureValues?.outputs?.some((row) => row.measurementProvenance !== WEIGHT_PROVENANCE) ||
      plan.fixtureValues?.scrapMetersSource !== WEIGHT_PROVENANCE || plan.fixtureValues?.scrapWeightProvenance !== WEIGHT_PROVENANCE ||
      plan.planSha256 !== hash(body) || Object.keys(plan.sourceRollInsertAllowlist || {}).some((table) => !Object.hasOwn(SOURCE_FIXTURE_INSERTS, table))) {
    fail('RUN20_PLAN_CONTRACT_INVALID', 'RUN-20 v2 must remain a V8-bound offline TEST_ONLY plan and cannot claim PASS.');
  }
  return true;
}

function beforeHistoricalCount(parentV8) { return Number(parentV8.document.before.historicalV2.totalMasterRows); }
function afterHistoricalCount(parentV8) { return Number(parentV8.document.after.historicalV2.totalMasterRows); }
function beforeOperationalCount(parentV8) { return Number(parentV8.document.before.operationalV3.totalMasterRows); }
function afterOperationalCount(parentV8) { return Number(parentV8.document.after.operationalV3.totalMasterRows); }

module.exports = { FORMAT, VERSION, V8_PARENT_FILE_SHA256, V8_OPERATIONAL, HISTORICAL, V8_TRANSITION_SNAPSHOT,
  WEIGHT_PROVENANCE, SOURCE_FIXTURE_INSERTS, loadPinnedBaselineReference, assertPinnedBaselineReference,
  assertV8Parent, executionKeyFromV8Payload, buildPlan, assertPlan, hash };
