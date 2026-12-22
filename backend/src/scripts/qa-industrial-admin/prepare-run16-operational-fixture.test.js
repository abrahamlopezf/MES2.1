'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./prepare-run16-operational-fixture');
const admin = require('./apply-admin');
const seal = require('./seal-operating-baseline');
const extension = require('./industrial-certification-baseline-extension.v1.cjs');

const EXECUTION_KEY = 'TFQA-20261214-A';

function validFormula() {
  return {
    id: 2,
    code: `TEST_ONLY_RUN16_${EXECUTION_KEY}`,
    name: 'TEST_ONLY RUN-16 formula',
    batch_size_kg: '500.00',
    cost_index: '1.1500',
    expected_yield_pieces: '100.00',
    allowed_extruders: [1],
    restricted_extruders: [],
    is_active: true,
    machine_allow_count: 1,
    machine_is_allowed: true,
    ingredients: Array.from({ length: 6 }, (_, index) => ({
      material_id: index + 1,
      material_name: `TEST_ONLY material ${index + 1}`,
      equivalence_tag_id: null,
      equivalence_tag_name: null,
      quantity: '80.00',
      percentage: '16.00',
      unit: 'KG',
      is_active: true,
    })),
  };
}

function validProjection() {
  const identity = fixture.buildIdentity(EXECUTION_KEY);
  return {
    identity,
    sessionId: 715,
    batch: {
      id: 90,
      batch_code: identity.batchCode,
      quantity: 2,
      notes: `${identity.fixtureMarker}: synthetic RUN-16`,
      area_code: 'EXTRUSION',
      created_by: 12,
      assigned_area_id: 7,
    },
    preparation: {
      id: 91,
      folio: identity.preparationFolio,
      formula_code: identity.formulaCode,
      formula_id: 2,
      destination_qr_code_id: 101,
      total_quantity: '500.000',
      remaining_quantity_kg: '500.000',
      status: 'PREPARADA',
      shift_session_id: 715,
      fixture_id: identity.fixtureId,
      test_only: true,
      prepared_by: 12,
      session_supervisor_id: 12,
    },
    containers: identity.qrCodes.map((qr_code, index) => ({
      qr_id: 101 + index,
      qr_code,
      assigned_area_id: 7,
      purpose: 'MIXTURE_CONTAINER',
      qr_status: 'EN_USO',
      traceable_id: index + 1,
      item_type: 'PREPARED_MIX',
      quantity_initial: '250.000',
      quantity_current: '250.000',
      trace_status: 'DISPONIBLE',
      reference_folio: identity.preparationFolio,
      fixture_id: identity.fixtureId,
      test_only: true,
      created_by: 12,
    })),
    queues: identity.qrCodes.map((consumption_order_qr_id, index) => ({
      id: 100 + index,
      extruder_id: 1,
      formula_id: 2,
      process_preparation_id: 91,
      shift_session_id: 715,
      consumption_order_qr_id,
      mixture_balance_initial_kg: '250.000',
      status: 'EN_ESPERA',
      fixture_id: identity.fixtureId,
    })),
    events: identity.qrCodes.map((qr_code) => ({
      qr_code,
      event_type: 'GENERACION_MEZCLA',
      performed_by: 12,
      fixture_id: identity.fixtureId,
      test_only: true,
    })),
  };
}

test('RUN-16 accepts only a canonical TEST_ONLY execution key and an existing positive UI session id', () => {
  const identity = fixture.buildIdentity(EXECUTION_KEY);
  assert.equal(identity.fixtureId, 'TF-RUN-16-TFQA-20261214-A');
  assert.equal(identity.formulaCode, 'TEST_ONLY_RUN16_TFQA-20261214-A');
  assert.equal(identity.preparationFolio, 'TF-RUN-16-TFQA-20261214-A-PREP-1');
  assert.deepEqual(identity.qrCodes, [
    'TF-RUN-16-TFQA-20261214-A-MIX-1',
    'TF-RUN-16-TFQA-20261214-A-MIX-2',
  ]);
  assert.equal(fixture.parseSessionId('715'), 715);
  assert.throws(() => fixture.buildIdentity('../other-db'), /TRACEFLOW_RUN16_EXECUTION_KEY/);
  for (const value of ['0', '-1', '001', 'abc', '1.1', '1000000000']) {
    assert.throws(() => fixture.parseSessionId(value), /shift_session_id/);
  }
});

test('the supplied session must already be open and owned by the TEST_ONLY outgoing supervisor', () => {
  const session = {
    id: 715,
    shift_date: '2026-12-14',
    shift_code: 'TURNO_A',
    status: 'ABIERTO',
    supervisor_id: 12,
    opened_at: '2026-12-14T06:00:00.000Z',
    closed_at: null,
    username: fixture.OUTGOING_ACTOR,
    is_active: true,
    must_change_password: false,
    role_code: 'SUPERVISOR_EXTRUSION',
    role_is_active: true,
    role_deleted_at: null,
    area_code: 'EXTRUSION',
    area_description: 'TEST_ONLY: Extrusion supervisors',
  };
  assert.equal(fixture.validateSession(session, 715).supervisorId, 12);
  assert.throws(() => fixture.validateSession({ ...session, status: 'CERRADO' }, 715), /not an open session/);
  assert.throws(() => fixture.validateSession({ ...session, username: fixture.INCOMING_ACTOR }, 715), /not an open session/);
  assert.throws(() => fixture.validateSession({ ...session, area_description: 'Production' }, 715), /not an open session/);
});

test('RUN-16 reuses only formula id 2 with its active six-item recipe and extruder-1 matrix grant', () => {
  const identity = fixture.buildIdentity(EXECUTION_KEY);
  const formula = validFormula();
  assert.equal(fixture.validateExistingFormula(formula, identity), formula);
  const snapshot = fixture.buildFormulaSnapshot(formula);
  assert.equal(snapshot.id, 2);
  assert.equal(snapshot.ingredients.length, 6);
  assert.equal(snapshot.batch_size_kg, 500);
  for (const invalid of [
    { ...formula, id: 3 },
    { ...formula, is_active: false },
    { ...formula, allowed_extruders: [3] },
    { ...formula, machine_is_allowed: false },
    { ...formula, ingredients: formula.ingredients.slice(0, 5) },
  ]) {
    assert.throws(() => fixture.validateExistingFormula(invalid, identity), /formula|machine|six/i);
  }
});

test('all fixture SQL is explicit INSERT-only and carries no operational UPDATE/DELETE/TRUNCATE path', () => {
  const statements = Object.values(fixture.INSERT_SQL);
  assert.equal(statements.length, 6);
  for (const sql of statements) {
    assert.match(sql.trim(), /^INSERT\s+INTO\s+public\./i);
    assert.doesNotMatch(sql, /\b(?:UPDATE|DELETE|TRUNCATE|UPSERT)\b/i);
    assert.doesNotMatch(sql, /ON\s+CONFLICT/i);
  }
});

test('fixture identity collisions fail closed; no existing row is reused', () => {
  assert.equal(fixture.assertNoCollisions({}), true);
  for (const field of ['batch_count', 'preparation_count', 'qr_count', 'traceable_count', 'queue_count', 'event_count']) {
    assert.throws(() => fixture.assertNoCollisions({ [field]: 1 }), /collision/);
  }
});

test('persisted fixture projection proves exact lineage, TEST_ONLY provenance and 500 kg mass balance', () => {
  const projection = validProjection();
  const result = fixture.verifyFixtureProjection(projection);
  assert.equal(result.preparationKg, 500);
  assert.deepEqual(result.containerKg, [250, 250]);
  assert.equal(result.queueBalanceKg, 500);
  assert.equal(result.generationEvents, 2);
  assert.deepEqual(result.qrCodes, projection.identity.qrCodes);

  const wrongBalance = validProjection();
  wrongBalance.containers[0].quantity_current = '249.999';
  assert.throws(() => fixture.verifyFixtureProjection(wrongBalance), /balance exactly/);
  const wrongSession = validProjection();
  wrongSession.queues[0].shift_session_id = 999;
  assert.throws(() => fixture.verifyFixtureProjection(wrongSession), /exact session/);
  const wrongEvent = validProjection();
  wrongEvent.events[1].fixture_id = 'OTHER-FIXTURE';
  assert.throws(() => fixture.verifyFixtureProjection(wrongEvent), /generation events/);
});

test('RUN-16 gate verifies the final extension fingerprint and row hashes without the obsolete pre-extension comparison', async () => {
  const historicalAfter = { fingerprintVersion: 2, globalMasterDataSha256: 'historical-extension-v2' };
  const liveV2 = { fingerprintVersion: 2, globalMasterDataSha256: 'historical-extension-v2' };
  const liveV3 = { fingerprintVersion: 3, globalMasterDataSha256: 'operational-extension-v3' };
  const priorV3 = { fingerprintVersion: 3, globalMasterDataSha256: 'original-operating-v3' };
  const rowHashes = new Map(admin.MASTER_DATA_TABLES.map(({ table }, index) => [table, [`extension-row-${index}`]]));
  const extensionDocument = {
    target: { instanceId: '923e4567-e89b-42d3-a456-426614174000' },
    finalOperatingFingerprint: liveV3,
    extensionEvidence: { historicalV2: { after: { tables: admin.MASTER_DATA_TABLES.map(({ table }) => ({
      table, rowHashes: [...rowHashes.get(table)],
    })) } } },
  };
  const sealed = {
    baseline: { globalMasterDataSha256: 'original-historical-v2' },
    initializationReport: { afterV2: { globalMasterDataSha256: 'post-init-historical-v2' } },
    operatingBaseline: { operatingFingerprint: priorV3 },
    baselineExtension: { document: extensionDocument },
  };
  const protectedEnv = { DB_TEST_INSTANCE_ID: extensionDocument.target.instanceId };
  const originals = {
    assertTarget: admin.assertTarget,
    resolvedSequences: admin.resolvedSequences,
    assertRuntimeAcl: admin.assertRuntimeAcl,
    fingerprintHistoricalV2: admin.fingerprintHistoricalV2,
    fingerprintCandidateV3: admin.fingerprintCandidateV3,
    assertLiveFingerprintAgainstApprovedBaseline: admin.assertLiveFingerprintAgainstApprovedBaseline,
    readRowHashSnapshots: extension.readRowHashSnapshots,
    readHistoricalV2RowHashes: seal.readHistoricalV2RowHashes,
    assertCurrentHistoricalRowsPreserved: seal.assertCurrentHistoricalRowsPreserved,
    assertLiveFingerprintsMatchInit: seal.assertLiveFingerprintsMatchInit,
  };
  let extensionComparison = null;
  try {
    admin.assertTarget = async () => true;
    admin.resolvedSequences = async () => [];
    admin.assertRuntimeAcl = async () => true;
    admin.fingerprintHistoricalV2 = async () => liveV2;
    admin.fingerprintCandidateV3 = async () => liveV3;
    admin.assertLiveFingerprintAgainstApprovedBaseline = (input) => {
      extensionComparison = input;
      assert.equal(input.baselineExtension.document, extensionDocument);
      assert.equal(input.liveCandidateV3, liveV3);
      return { approvedFingerprint: liveV3, source: 'BASELINE_EXTENSION_V1' };
    };
    extension.readRowHashSnapshots = async (_client, contracts, options) => {
      assert.equal(contracts, admin.MASTER_DATA_TABLES);
      assert.equal(options.historical, true);
      return rowHashes;
    };
    seal.readHistoricalV2RowHashes = async () => { throw new Error('The old initialization-only row verifier must not run after extension.'); };
    seal.assertCurrentHistoricalRowsPreserved = () => { throw new Error('The extension rows are not the initialization-only snapshot.'); };
    seal.assertLiveFingerprintsMatchInit = () => { throw new Error('The extension live fingerprint must be checked against its final seal.'); };

    const result = await fixture.verifySealedTargetAndBaseline({}, protectedEnv, sealed);
    assert.equal(result.operatingFingerprintV3, liveV3.globalMasterDataSha256);
    assert.equal(result.postInitializationFingerprintV2, 'post-init-historical-v2');
    assert.equal(result.postExtensionHistoricalFingerprintV2, liveV2.globalMasterDataSha256);
    assert.equal(result.historicalBaselineSha256, 'original-historical-v2');
    assert.equal(extensionComparison.expectedInstanceId, protectedEnv.DB_TEST_INSTANCE_ID);
  } finally {
    Object.assign(admin, {
      assertTarget: originals.assertTarget,
      resolvedSequences: originals.resolvedSequences,
      assertRuntimeAcl: originals.assertRuntimeAcl,
      fingerprintHistoricalV2: originals.fingerprintHistoricalV2,
      fingerprintCandidateV3: originals.fingerprintCandidateV3,
      assertLiveFingerprintAgainstApprovedBaseline: originals.assertLiveFingerprintAgainstApprovedBaseline,
    });
    extension.readRowHashSnapshots = originals.readRowHashSnapshots;
    Object.assign(seal, {
      readHistoricalV2RowHashes: originals.readHistoricalV2RowHashes,
      assertCurrentHistoricalRowsPreserved: originals.assertCurrentHistoricalRowsPreserved,
      assertLiveFingerprintsMatchInit: originals.assertLiveFingerprintsMatchInit,
    });
  }
});
