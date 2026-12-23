'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fixture = require('./initialize-test-fixtures');

test('RUN-16 fixture identities are unique, canonical and TEST_ONLY scoped', () => {
  const first = fixture.buildRun16FixtureIdentity('20261214-A');
  const second = fixture.buildRun16FixtureIdentity('20261214-B');
  assert.equal(first.fixtureId, 'TF-RUN-16-20261214-A');
  assert.equal(first.formulaCode, 'TEST_ONLY_RUN16_20261214-A');
  assert.equal(first.preparationTotalKg, 500);
  assert.deepEqual(first.containerWeightsKg, [250, 250]);
  assert.equal(new Set([...first.containerQrCodes, ...second.containerQrCodes]).size, 4);
  assert.throws(() => fixture.buildRun16FixtureIdentity('../qa'), /executionKey/);
});

test('approved catalog package must match owner digest, row count and no pending identities', () => {
  const rows = Array.from({ length: 1077 }, (_, index) => ({ articleCode: `TEST-${index}` }));
  const bytes = Buffer.from(JSON.stringify(rows));
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.deepEqual(fixture.validateAuthorizedPackage({ rows, bytes, approvedSha256: digest }), {
    sha256: digest.toUpperCase(), rowCount: 1077, source: 'owner-approved package', applied: false,
  });
  assert.throws(() => fixture.validateAuthorizedPackage({ rows, bytes, approvedSha256: '0'.repeat(64) }), /SHA-256/);
  assert.throws(() => fixture.validateAuthorizedPackage({ rows, bytes, approvedSha256: digest, pendingArticleCodes: ['TEST-4'] }), /pending identity/);
  assert.throws(() => fixture.validateAuthorizedPackage({ rows: rows.slice(0, -1), bytes, approvedSha256: digest }), /1,077/);
});

test('formula clone copies source recipe and yields exactly without declaring equivalence', () => {
  const identity = fixture.buildRun16FixtureIdentity('runA');
  const source = {
    id: 42, name: 'Approved formula', description: 'Source', batch_size_kg: '500.00',
    expected_yield_pieces: '100.00', expected_yield_kg: '450.00',
    allowed_extruders: [1, 3], restricted_extruders: [4], is_active: true,
    ingredients: [{ material_id: 8, quantity: '10.00', percentage: '100.00', unit: 'KG', is_restricted_on_machine_4: false, restricted_machine_ids: [] }],
  };
  const cloned = fixture.copyVerifiedFormula(source, identity);
  assert.equal(cloned.formula.code, identity.formulaCode);
  assert.equal(cloned.formula.expected_yield_kg, source.expected_yield_kg);
  assert.equal(cloned.formula.is_active, source.is_active);
  assert.deepEqual(cloned.ingredients[0], source.ingredients[0]);
  assert.throws(() => fixture.copyVerifiedFormula({ ...source, ingredients: [] }, identity), /complete ingredient recipe/);
  const specification = fixture.buildRun16FixtureSpecification(source, identity);
  assert.equal(specification.preparation.total_quantity, 500);
  assert.deepEqual(specification.containers.map((row) => row.capacity_kg), [250, 250]);
  assert.deepEqual(specification.queues.map((row) => row.extruder_id), [1, 1]);
  assert.throws(() => fixture.buildRun16FixtureSpecification({ ...source, allowed_extruders: [3] }, identity), /allows extruder 1/);
});

test('preflight rejects target, guard or Master Data uncertainty and any collision', () => {
  const identity = fixture.buildRun16FixtureIdentity('safe1');
  const goodGate = {
    database: fixture.TARGET.database, host: fixture.TARGET.host, port: fixture.TARGET.port,
    profile: fixture.TARGET.profile, marker: fixture.TARGET.marker, owner: fixture.TARGET.migrator,
    currentUser: fixture.TARGET.migrator, guardCount: 60, masterDataFingerprintValid: true,
    runtimeCanWriteMasterData: false,
  };
  assert.equal(fixture.validateIndustrialGate(goodGate), true);
  assert.throws(() => fixture.validateIndustrialGate({ ...goodGate, guardCount: 59 }), /60 guards/);
  assert.throws(() => fixture.validateIndustrialGate({ ...goodGate, database: 'sistema_enterprise' }), /exact target/);
  assert.equal(fixture.assertNoIdentityCollisions(identity, {}), true);
  assert.throws(() => fixture.assertNoIdentityCollisions(identity, { [identity.containerQrCodes[0]]: true }), /collision/);
});

test('plan requires two existing TEST_ONLY actors and reports catalog as unapplied', () => {
  const identity = fixture.buildRun16FixtureIdentity('plan1');
  const proof = { sha256: 'a'.repeat(64), rowCount: 1077, applied: false };
  const formulaClone = { sourceFormulaId: 3, ingredients: [{}] };
  const actors = [
    { username: 'qa_out', testOnly: true, active: true, area: 'EXTRUSION' },
    { username: 'qa_in', testOnly: true, active: true, area: 'EXTRUSION' },
  ];
  const plan = fixture.summarizeRun16Plan({ identity, packageProof: proof, formulaClone, existingActors: actors, existingReferences: { activeExtruders: [1, 3], activeQrBatchAreaId: 12 } });
  assert.equal(plan.executionAllowed, false);
  assert.equal(plan.catalogApplied, false);
  assert.deepEqual(plan.approvedPermissionCodes, ['inventory.receive', 'qr.generate', 'qr.create']);
  assert.throws(() => fixture.summarizeRun16Plan({ identity, packageProof: proof, formulaClone, existingActors: actors.slice(0, 1), existingReferences: {} }), /two distinct existing/);
});

