'use strict';

// TEST_ONLY fixture planner for the industrial disposable database. This module
// is deliberately pure: orchestration must review the returned plan before any
// separately authorized executor performs SQL. It never connects to PostgreSQL.
const crypto = require('node:crypto');

const TARGET = Object.freeze({
  database: 'sistema_enterprise_qa_industrial_disposable',
  host: '127.0.0.1',
  port: 5432,
  profile: 'industrial-disposable',
  runtime: 'traceflow_test_disposable_app',
  migrator: 'traceflow_test_disposable_migrator',
  marker: 'traceflow-qa-industrial-disposable-v1',
});
const REQUIRED_GUARD_COUNT = 60;
const APPROVED_PERMISSION_CODES = Object.freeze(['inventory.receive', 'qr.generate', 'qr.create']);
const TEST_ONLY_PREFIX = 'TF-RUN-16-';

function canonicalExecutionKey(value) {
  const key = String(value || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(key)) {
    throw new TypeError('executionKey must contain 1-48 ASCII letters, digits, dot, underscore or hyphen.');
  }
  return key;
}

function buildRun16FixtureIdentity(executionKey) {
  const key = canonicalExecutionKey(executionKey);
  const fixtureId = `${TEST_ONLY_PREFIX}${key}`;
  return Object.freeze({
    executionKey: key,
    fixtureId,
    formulaCode: `TEST_ONLY_RUN16_${key}`,
    preparationFolio: `${fixtureId}-PREP-1`,
    preparationTotalKg: 500,
    containerQrCodes: Object.freeze([`${fixtureId}-MIX-1`, `${fixtureId}-MIX-2`]),
    containerWeightsKg: Object.freeze([250, 250]),
    batchCode: `${fixtureId}-QR-BATCH`,
  });
}

function validateAuthorizedPackage({ rows, bytes, approvedSha256, pendingArticleCodes = [] } = {}) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('The approved package must be supplied as its original bytes.');
  const actual = crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
  const approved = String(approvedSha256 || '').toUpperCase();
  if (!/^[A-F0-9]{64}$/.test(approved) || actual !== approved) {
    throw new Error('Catalog package SHA-256 does not match the owner-approved digest.');
  }
  if (!Array.isArray(rows) || rows.length !== 1077) throw new Error('The approved catalog input must contain exactly 1,077 rows.');
  const pending = new Set(pendingArticleCodes.map((code) => String(code).trim()).filter(Boolean));
  const excluded = rows.filter((row) => pending.has(String(row?.articleCode || '').trim()));
  if (excluded.length) throw new Error('The package includes a pending identity exception; refusing fixture preparation.');
  return Object.freeze({ sha256: actual, rowCount: rows.length, source: 'owner-approved package', applied: false });
}

function copyVerifiedFormula(source, identity) {
  if (!source || !Number.isInteger(Number(source.id)) || source.is_active !== true || !Array.isArray(source.ingredients) || source.ingredients.length === 0) {
    throw new Error('Blocked: no verified source formula with its complete ingredient recipe is available.');
  }
  const code = identity?.formulaCode;
  if (typeof code !== 'string' || !/^TEST_ONLY_RUN16_[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(code)) {
    throw new Error('Formula clone must use the exact TEST_ONLY RUN-16 execution identity.');
  }
  const exactFields = ['name', 'description', 'batch_size_kg', 'expected_yield_pieces', 'expected_yield_kg', 'allowed_extruders', 'restricted_extruders', 'is_active'];
  const formula = { code };
  for (const field of exactFields) {
    if (!Object.hasOwn(source, field) || source[field] == null) throw new Error(`Verified source formula is missing ${field}.`);
    formula[field] = structuredClone(source[field]);
  }
  const ingredients = source.ingredients.map((ingredient) => {
    for (const field of ['material_id', 'quantity', 'percentage', 'unit', 'is_restricted_on_machine_4', 'restricted_machine_ids']) {
      if (ingredient[field] == null) throw new Error(`Verified source recipe is missing ingredient ${field}.`);
    }
    return Object.freeze({
      material_id: ingredient.material_id,
      quantity: ingredient.quantity,
      percentage: ingredient.percentage,
      unit: ingredient.unit,
      is_restricted_on_machine_4: ingredient.is_restricted_on_machine_4,
      restricted_machine_ids: structuredClone(ingredient.restricted_machine_ids),
    });
  });
  return Object.freeze({ formula: Object.freeze(formula), ingredients: Object.freeze(ingredients), sourceFormulaId: Number(source.id), testOnly: true });
}

function buildRun16FixtureSpecification(source, identity) {
  if (!source || source.is_active !== true || Number(source.batch_size_kg) !== 500 ||
      !Array.isArray(source.allowed_extruders) || !source.allowed_extruders.map(Number).includes(1)) {
    throw new Error('RUN-16 needs a verified active 500 kg versioned formula that allows extruder 1.');
  }
  const formulaClone = copyVerifiedFormula(source, identity);
  return Object.freeze({
    formula: formulaClone,
    preparation: Object.freeze({ folio: identity.preparationFolio, total_quantity: 500, unit: 'KG' }),
    containers: Object.freeze(identity.containerQrCodes.map((qr_code, index) => Object.freeze({ qr_code, capacity_kg: 250, container_number: index + 1 }))),
    queues: Object.freeze(identity.containerQrCodes.map((mixture_qr) => Object.freeze({ extruder_id: 1, mixture_qr, remaining_balance_kg: 250 }))),
  });
}

function assertNoIdentityCollisions(identity, collisions = {}) {
  const expected = [identity.formulaCode, identity.batchCode, identity.preparationFolio, ...identity.containerQrCodes];
  const found = expected.filter((name) => collisions[name]);
  if (collisions.fixtureId || found.length) {
    throw new Error(`TEST_ONLY fixture identity collision; no rows may be reused or overwritten (${[...(collisions.fixtureId ? [identity.fixtureId] : []), ...found].join(', ')}).`);
  }
  return true;
}

function validateIndustrialGate(gate) {
  if (!gate || gate.database !== TARGET.database || gate.host !== TARGET.host || Number(gate.port) !== TARGET.port ||
      gate.profile !== TARGET.profile || gate.marker !== TARGET.marker || gate.owner !== TARGET.migrator ||
      gate.currentUser !== TARGET.migrator || Number(gate.guardCount) !== REQUIRED_GUARD_COUNT ||
      gate.masterDataFingerprintValid !== true || gate.runtimeCanWriteMasterData !== false) {
    throw new Error('Industrial fixture preparation refused: exact target, fingerprint, least-privilege runtime, and all 60 guards must be verified.');
  }
  return true;
}

function summarizeRun16Plan({ identity, packageProof, formulaClone, existingActors, existingReferences }) {
  if (!identity?.fixtureId || !packageProof || !formulaClone) throw new TypeError('Identity, approved package proof, and verified source recipe are required.');
  if (!Array.isArray(existingActors) || existingActors.length !== 2 || new Set(existingActors.map((actor) => actor.username)).size !== 2 ||
      existingActors.some((actor) => !actor.testOnly || !actor.active || actor.area !== 'EXTRUSION')) {
    throw new Error('RUN-16 requires two distinct existing active TEST_ONLY extrusion supervisors; users are not created or reset here.');
  }
  if (!existingReferences?.activeExtruders?.length || !existingReferences?.activeQrBatchAreaId) {
    throw new Error('RUN-16 requires verified existing TEST_ONLY machine and QR batch area references.');
  }
  return Object.freeze({
    fixtureId: identity.fixtureId,
    executionKey: identity.executionKey,
    formulaCode: identity.formulaCode,
    sourceFormulaId: formulaClone.sourceFormulaId,
    copiedIngredientCount: formulaClone.ingredients.length,
    actorUsernames: Object.freeze(existingActors.map((actor) => actor.username)),
    packageSha256: packageProof.sha256,
    packageRows: packageProof.rowCount,
    catalogApplied: false,
    approvedPermissionCodes: APPROVED_PERMISSION_CODES,
    collisionPolicy: 'fail-closed; insert-only; never update/delete existing rows',
    executionAllowed: false,
    blocker: 'A separate reviewed executor must construct and apply the transaction after the full live target, ACL, reference, schedule, and guard preflight.',
  });
}

module.exports = {
  TARGET, REQUIRED_GUARD_COUNT, APPROVED_PERMISSION_CODES,
  canonicalExecutionKey, buildRun16FixtureIdentity, validateAuthorizedPackage,
  copyVerifiedFormula, buildRun16FixtureSpecification, assertNoIdentityCollisions, validateIndustrialGate,
  summarizeRun16Plan,
};
