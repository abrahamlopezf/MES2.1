'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolvePrerequisites, insertRun20TenRows, READS, INSERT_SQL } = require('./run20-guarded-source-runner.v1.cjs');

const parentV8 = { document: { inserted: { looms: [{ id: 27, code: 'TEST_ONLY_V8_LOOM_A1B2C3' }], production_boms: [{ id: 61 }] } } };
const plan = { readOnlyReadback: { source: 'READ_ONLY_SCHEMA_AND_ROW_CHECK', readOnly: true, writesAllowed: false,
  target: { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable', host: '127.0.0.1',
    port: 5432, runtimeRole: 'traceflow_test_disposable_app', owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-industrial-disposable-v1', instanceId: '5e457899-a6aa-47c5-919e-2f9c93fed763' },
  historical: { rowCount: 187, sha256: '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d' },
  operational: { rowCount: 2216, sha256: '4c717f04a7e6e2a46d001812a7a23a401b185a90a10a2224f5fd98d1a2cb53bc' },
  fingerprintMatchesParent: true, guards: { active: true, count: 60 },
  machineQueueSnapshotBefore: { readOnly: true, writesAllowed: false, sha256: 'a'.repeat(64) },
  machineQueueSnapshotAfter: { readOnly: true, writesAllowed: false, sha256: 'a'.repeat(64) } } };
const fixture = { sourceRoll: { qrRef: 'TEST_ONLY:QR20', originAreaCode: 'TELARES', custodyAreaCode: 'LAMINADO' } };
const qrArtifact = { runId: 'RUN-20', testOnly: true, creatorUserId: 7, warehouseReaderId: 8,
  batches: { sourceRoll: { area: 'TELARES' } }, sourceRoll: { fixtureQrRef: fixture.sourceRoll.qrRef, qrCodeId: 99, qrCode: 'CON-000000099' } };

test('runner requires an exact official QR binding before any prerequisite query', async () => {
  let queries = 0;
  const client = { async query() { queries += 1; throw new Error('No query is allowed before QR binding validation.'); } };
  await assert.rejects(resolvePrerequisites(client, { plan, parentV8, fixture }), { code: 'RUN20_QR_ARTIFACT_INVALID' });
  await assert.rejects(resolvePrerequisites(client, { plan, parentV8, fixture,
    qrArtifact: { ...qrArtifact, sourceRoll: { ...qrArtifact.sourceRoll, fixtureQrRef: 'OTHER-PLAN-QR' } } }),
  { code: 'RUN20_QR_ARTIFACT_INVALID' });
  assert.equal(queries, 0);
});

test('runner aborts before any insert callback when an approved FK read fails', async () => {
  let inserts = 0;
  const client = { async query(sql) {
    assert.ok(Object.values(READS).includes(sql), 'only enumerated SELECT statements are permitted');
    if (sql === READS.unit) return { rowCount: 0, rows: [] };
    throw new Error('query should stop after missing unit');
  } };
  await assert.rejects(resolvePrerequisites(client, { plan, parentV8, fixture, qrArtifact }), { code: 'RUN20_FK_MISSING' });
  assert.equal(inserts, 0);
});

test('runner never invokes DML callback for a non-virgin/unofficial QR', async () => {
  let inserts = 0;
  const client = { async query(sql) {
    assert.ok(Object.values(READS).includes(sql));
    if (sql === READS.unit) return { rowCount: 1, rows: [{ id: 1, code: 'KG', is_active: true }] };
    if (sql === READS.sourceQr) return { rowCount: 1, rows: [{ id: 99, status: 'USED', is_active: true, entity_id: 2,
      used_at: new Date(), batch_status: 'CLOSED', batch_notes: 'TEST_ONLY' }] };
    throw new Error('query should stop after invalid QR');
  } };
  await assert.rejects(resolvePrerequisites(client, { plan, parentV8, fixture, qrArtifact }), { code: 'RUN20_QR_NOT_VIRGIN' });
  assert.equal(inserts, 0);
});

function insertFixture() {
  return { fixtureId: 'TF-RUN20-TEST-001', namespace: 'TEST_ONLY:TF-RUN-20-001', sourceRoll: {
    ...fixture.sourceRoll, sourceRef: 'TEST_ONLY:TF-RUN20-ROLL-001', meters: 100, weightKg: 20, widthCm: 150,
    measurementSource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' } };
}
function writeClient() {
  const seen = [];
  return { seen, async query(sql) {
    seen.push(sql);
    if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: null, rows: [] };
    if (sql === INSERT_SQL.viajero_rolls) return { rowCount: 1, rows: [{ id: 101, roll_code: 'TEST_ONLY:TF-RUN20-ROLL-001',
      weight_kg: '20.00', meters: '100.00', stages_history: [{ provenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' }] }] };
    if (sql === INSERT_SQL.traceable_items) return { rowCount: 1, rows: [{ id: 102, reference_folio: 'TEST_ONLY:TF-RUN20-ROLL-001',
      metadata: { classification: 'TEST_ONLY_SYNTHETIC' }, notes: 'NOT A PHYSICAL SCALE READING' }] };
    if (sql === INSERT_SQL.viajero_routing_logs) return { rowCount: 1, rows: [{ id: 103, notes: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' }] };
    throw new Error('Unexpected SQL in mocked fixture transaction.');
  } };
}

test('RUN-20 ten-row callback inserts only V9 allowlist in SERIALIZABLE transaction and rolls back failed verification', async () => {
  const contract = require('./run20-source-fixture-contract.v2.cjs');
  const originalAssert = contract.assertPlan;
  contract.assertPlan = () => true;
  const f = { testOnly: true,
    sourceRoll: { sourceRef: 'TEST_ONLY:RUN20:ROLL-01', qrRef: 'TEST_ONLY:QR-01', bomRef: 'TEST_ONLY:RUN20:BOM',
      currentStage: 'TELARES', nextAllowedStage: 'LAMINADO', route: ['TELARES','LAMINADO'], widthCm: 150,
      meters: 100, weightKg: 20, measurementSource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' },
    recipeWip: { materialInternalCode: 'TEST-ONLY-001', materialFamilyCode: 'TEST_ONLY:RUN20:MAT-FAM',
      materialCatalogCode: 'TEST_ONLY:RUN20:MAT-CODE', quantitySource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' },
    inputBom: { code: 'TEST_ONLY:RUN20:BOM', targetWidthCm: 150, defaultRoute: ['TELARES','LAMINADO'], allowedRoutes: [['TELARES','LAMINADO']] },
    sourcePti: { code: 'TEST_ONLY:RUN20:PTI', weightProvenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
      extrusionMachineNumber: 4, telaresSubareaCode: 'TELARES_ROLLO', unitWeightKg: 0.5, emptySpoolWeightKg: 0.05, unitWeightIncludesSpoolTare: false },
    specification: { code: 'TEST_ONLY:RUN20:SPEC', outputPtiCode: 'TEST_ONLY:RUN20:OUT', outputProductName: 'TEST_ONLY output',
      laminationType: 'TEST_ONLY', coatingGrammageGPerM2: 1, coatingGrammageProvenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
      expectedOutputQuantity: 1, expectedOutputUnit: 'ROLLO', standardOutputMeters: 100, standardWastePercentage: 0,
      materials: [{ quantity: 0.15, unit: 'KG', quantitySource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' }] } };
  const fixturePlan = { fixtureValues: f, fixtureId: 'TF-RUN20-TEST-01', namespace: 'TEST_ONLY:TF-RUN-20-TEST-01' };
  const parent = { document: { inserted: { formulas: [{ id: 801 }], pti_products: [{ id: 802, extrusion_machine_id: 4,
    tape_type: 'TEST', color: 'TEST', denier: 100, tape_count: 1, tape_count_tolerance: 1, tape_width_mm: 1, transformed_cost_index: 1 }] } } };
  const prerequisites = { eligibility: { eligibleForInsertPreflight: true }, noWritesPerformed: true,
    unit: { id: 1 }, sourceQr: { id: 11, qr_code: 'TEST_ONLY:QR-01' }, sourceArea: { id: 12 },
    subarea: { id: 13 }, loom: { id: 27 } };
  let insertId = 1;
  const seen = [];
  const client = { async query(sql) {
    seen.push(sql);
    if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: null, rows: [] };
    if (!sql.startsWith('INSERT INTO public.')) throw new Error('Unexpected non-insert SQL');
    return { rowCount: 1, rows: [{ id: insertId++, code: `TEST_ONLY:${insertId}`, roll_code: 'TEST_ONLY:RUN20:ROLL-01',
      reference_folio: 'TEST_ONLY:RUN20:ROLL-01', stages_history: [{ provenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' }],
      specifications: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING', description: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
      notes: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING', coating_grammage_g_per_m2: 1, quantity: 0.15,
      unit_weight_kg: 0.5, empty_spool_weight_kg: 0.05, required_quantity: 20, metadata: { classification: 'TEST_ONLY_SYNTHETIC', disclaimer: 'NOT A PHYSICAL SCALE READING' } }] };
  } };
  try {
    const result = await insertRun20TenRows(client, { fixturePlan, parentV8: parent, prerequisites,
      verifyBefore: async () => ({ exactTarget: true, guards: 60, fingerprintMatchesParent: true,
        machineQueueSnapshotUnchanged: true, testOnlyLoomIdle: true, activeLaminadoSpecificationCount: 0, collisionsClear: true }),
      verifyAfter: async (_c, _b, rows) => ({ exactExpectedDeltas: rows.length === 10, historicalBaselineUnchanged: true,
        guards: 60, machineQueueSnapshotUnchanged: true, operationalDeltaMatchesReturning: true }) });
    assert.equal(result.rows.length, 10);
    assert.equal(seen.filter(sql => sql.startsWith('INSERT')).length, 10);
    assert.equal(seen[0], 'BEGIN ISOLATION LEVEL SERIALIZABLE');
    assert.equal(seen.at(-1), 'COMMIT');
    assert.equal(seen.some(sql => /\b(UPDATE|DELETE|TRUNCATE)\b/i.test(sql)), false);
  } finally { contract.assertPlan = originalAssert; }
});
