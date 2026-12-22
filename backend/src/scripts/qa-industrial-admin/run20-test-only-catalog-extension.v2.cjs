'use strict';

// Offline v2 RUN-20 catalog contract. It carries the approved 1:N synthetic
// plan without connecting to a database or changing earlier seals.
const crypto = require('node:crypto');
const run17Run20V1 = require('./run17-run20-fixture-extension.v1.cjs');

const FORMAT = 'traceflow-run20-test-only-catalog-extension';
const VERSION = 2;
const EXCEPTION_MANIFEST = Object.freeze({
  file: 'catalog-excluded-14-row-manifest-20261213.NOT_AUTHORIZED.json',
  status: 'NOT_AUTHORIZED_FOR_LOAD',
  totalRows: 14,
  categories: Object.freeze({ FAMILY_CLARIFICATION: 6, IDENTITY_EVIDENCE_REQUIRED: 6, OUT_OF_SCOPE_OTR: 2 }),
  imported: false,
  modified: false,
});

function fail(message) { throw Object.assign(new Error(`RUN-20 v2 contract invalid: ${message}`), { code: 'RUN20_V2_CONTRACT_INVALID' }); }
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function hash(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}
function assertApprovedSyntheticPlan(run) {
  run17Run20V1.assertRun20ColumnContract(run);
  const f = run.plan.fixtureValues;
  const spec = f.specification;
  if (run.plan.status !== 'READY_FOR_TARGET_PREFLIGHT' || run.plan.databaseWrites !== false || f.testOnly !== true ||
      f.ownerAuthorizedTestOnlyFixture !== true || f.operationRef !== 'POST /api/laminado/wip/transform-roll' ||
      f.actor?.role !== 'OPERADOR_LAMINADO' || f.sourceRoll?.weightKg !== 20 || f.sourceRoll?.meters !== 100 ||
      f.sourceRoll?.widthCm !== 150 || f.sourceRoll?.underCustody !== true || f.sourceRoll?.custodyAreaCode !== 'LAMINADO' ||
      f.sourceRoll?.pickedOrderDestination !== 'LAMINADO' || f.inputBom?.targetWidthCm !== 150 ||
      f.inputBom?.productKind !== 'ROLLO_TELA' || f.specification?.maxOutputsPerInput !== 2 ||
      f.specification?.standardOutputMeters !== 100 || f.specification?.coatingGrammageGPerM2 !== 1 ||
      f.specification?.standardWastePercentage !== 0 || f.specification?.allowedBomRef !== f.inputBom?.code ||
      f.sourcePti?.formulaRef !== 'PARENT_V8.RUN12.formula.code' || f.scrapMeters !== 0 || f.scrapWeightKg !== 0 ||
      f.recipeWip?.initialKg !== 0.15 || f.recipeWip?.expectedRemainingKg !== 0 ||
      f.outputs?.length !== 2 || f.outputs[0].metersOut !== 60 || f.outputs[0].weightKg !== 12.09 ||
      f.outputs[1].metersOut !== 40 || f.outputs[1].weightKg !== 8.06 ||
      EXCEPTION_MANIFEST.totalRows !== 14 || Object.values(EXCEPTION_MANIFEST.categories).reduce((a, b) => a + b, 0) !== 14) {
    fail('approved scenario, measurements, custody, or exception boundary changed.');
  }
  const errors = require('./industrial-scenario-fixtures.v1.cjs').validateRunInput('RUN-20', f);
  if (errors.length) fail(`approved fixture does not satisfy current contract: ${errors.join(' ')}`);
  return true;
}

function buildExtensionArtifact(parentSeal) {
  const packagePlan = run17Run20V1.buildFixturePackagePlan(parentSeal);
  const run = packagePlan.runs['RUN-20'];
  assertApprovedSyntheticPlan(run);
  const payload = {
    format: FORMAT,
    version: VERSION,
    status: 'PLAN_ONLY_NOT_EXECUTED',
    applied: false,
    databaseWrites: false,
    target: packagePlan.target,
    parentSeal: packagePlan.parentSeal,
    runId: 'RUN-20',
    executionKey: packagePlan.executionKeys['RUN-20'],
    fixtureId: run.fixtureId,
    namespace: run.namespace,
    collisionKeys: run.collisionKeys,
    approvedSyntheticPlan: run.plan,
    catalogInsertContract: Object.freeze({
      insertOnly: true,
      updateDeleteTruncate: false,
      approvedRows: Object.freeze([
        Object.freeze({ table: 'production_boms', purpose: 'unique synthetic source BOM', code: run.plan.fixtureValues.inputBom.code }),
        Object.freeze({ table: 'laminado_specifications', purpose: 'unique synthetic 1:N Laminado specification', code: run.plan.fixtureValues.specification.code,
          outputPtiCode: run.plan.fixtureValues.specification.outputPtiCode }),
      ]),
      columnLimits: run17Run20V1.RUN20_COLUMN_LIMITS,
      sourcePtiFormulaRefTemplate: 'PARENT_V8.RUN12.formula.code',
      insertColumnAllowlistSha256: hash(run17Run20V1.INSERT_COLUMN_ALLOWLIST),
    }),
    workflowPrerequisites: Object.freeze([
      'A new RUN-20 source roll created by the approved Telares workflow.',
      'A picked Corte order and readback proving the roll is in Laminado custody.',
      'Run-scoped TEST_ONLY WIP material and virgin output QR identities generated through approved application workflows.',
    ]),
    exceptionManifest: EXCEPTION_MANIFEST,
    priorExtensionV1: Object.freeze({ status: 'PRESERVED', changed: false }),
    createdAt: new Date().toISOString(),
  };
  const document = Object.freeze({ ...payload, artifactSha256: hash(payload) });
  assertExtensionArtifact(document, parentSeal);
  return document;
}

function assertExtensionArtifact(document, parentSeal) {
  const payload = { ...document };
  delete payload.artifactSha256;
  if (document?.format !== FORMAT || document.version !== VERSION || document.status !== 'PLAN_ONLY_NOT_EXECUTED' ||
      document.applied !== false || document.databaseWrites !== false ||
      document.artifactSha256 !== hash(payload) ||
      document.parentSeal?.fileSha256 !== parentSeal?.fileSha256 ||
      document.parentSeal?.payloadSha256 !== parentSeal?.payloadSha256 ||
      document.parentSeal?.contractVersion !== 3 ||
      document.exceptionManifest?.totalRows !== 14 || document.exceptionManifest?.modified !== false ||
      document.exceptionManifest?.imported !== false ||
      Object.entries(EXCEPTION_MANIFEST.categories).some(([key, count]) => document.exceptionManifest.categories?.[key] !== count) ||
      document.priorExtensionV1?.changed !== false ||
      document.catalogInsertContract?.insertOnly !== true || document.catalogInsertContract?.updateDeleteTruncate !== false) {
    fail('artifact seal, v3 parent, or exception boundary mismatches.');
  }
  const run = {
    fixtureId: document.fixtureId,
    namespace: document.namespace,
    collisionKeys: document.collisionKeys,
    plan: document.approvedSyntheticPlan,
  };
  assertApprovedSyntheticPlan(run);
  if (document.catalogInsertContract.approvedRows.length !== 2 ||
      document.catalogInsertContract.approvedRows.some((row) => !['production_boms', 'laminado_specifications'].includes(row.table)) ||
      document.catalogInsertContract.approvedRows[0].code !== run.plan.fixtureValues.inputBom.code ||
      document.catalogInsertContract.approvedRows[1].code !== run.plan.fixtureValues.specification.code ||
      document.catalogInsertContract.approvedRows[1].outputPtiCode !== run.plan.fixtureValues.specification.outputPtiCode) {
    fail('additive catalog row scope differs from the approved RUN-20 plan.');
  }
  return true;
}

module.exports = { FORMAT, VERSION, EXCEPTION_MANIFEST, assertApprovedSyntheticPlan, buildExtensionArtifact, assertExtensionArtifact };
