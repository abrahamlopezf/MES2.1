'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const initializer = require('./laminado-master-slot-initializer.v4.cjs');
const admin = require('./apply-admin');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const BASELINE_SHA = 'a'.repeat(64);
const CANDIDATE_SHA = 'b'.repeat(64);

function fixture() {
  return {
    testOnly: true,
    code: 'TEST_ONLY_LAMINADO_MASTER_V4',
    output_pti_code: 'TEST_ONLY_LAMINADO_PTI_V4',
    name: 'TEST_ONLY Laminado master v4',
    description: 'TEST_ONLY versioned Laminado master fixture.',
    lamination_type: 'EXTRUSION_COATING',
    target_width_cm: 50,
    coating_grammage_g_per_m2: 20,
    output_product_name: 'TEST_ONLY Laminado roll',
    expected_output_quantity: 2,
    expected_output_unit: 'ROLLO',
    standard_output_meters: 100,
    standard_waste_percentage: 0,
    cost_transformation_index: 1,
    loom_roll_requirements: {
      allowed_bom_ids: [19],
      accepted_input_stages: ['TELARES'],
      max_outputs_per_input: 2,
      notes: 'TEST_ONLY RUN-20 fixture; matches the approved TELARES input contract.',
    },
    is_active: true,
    is_catalog_master: true,
  };
}

function hbaEvidence() {
  const roles = [admin.TARGET.runtime, admin.TARGET.migrator];
  return {
    format: 'traceflow-industrial-hba-policy-attestation',
    version: 1,
    attestedByOwner: true,
    effectivePolicy: 'ONLY_TWO_AUTHORIZED_QA_DATABASES_ALLOWED',
    verifiedOn: '2026-12-14',
    source: 'owner-provided read-only administrator verification of pg_hba_file_rules',
    target: { host: '127.0.0.1', port: 5432 },
    observed: { ruleCount: 12, errorCount: 0 },
    authorizedTargets: [
      { database: 'sistema_enterprise_test_disposable', ruleNumbers: [114, 116, 118] },
      { database: admin.TARGET.database, ruleNumbers: [120], type: 'host', address: '127.0.0.1/32', authMethod: 'scram-sha-256' },
    ],
    rejectRules: [
      { ruleNumber: 122, type: 'local', database: 'all', authMethod: 'reject', roles },
      { ruleNumber: 124, type: 'host', database: 'all', address: 'all', authMethod: 'reject', roles },
    ],
    generalRulesStartAt: 128,
  };
}

function gateEvidence(phase) {
  const candidate = phase === 'after';
  const other = 'sistema_enterprise_test_disposable';
  const databases = [other, admin.TARGET.database].map((database) => ({
    database,
    datallowconn: true,
    database_owner: admin.TARGET.migrator,
    runtime_acl_connect: true,
    migrator_acl_connect: true,
  }));
  const hbaHandshakes = databases.flatMap((database) => [admin.TARGET.runtime, admin.TARGET.migrator].map((role) => ({
    database: database.database,
    role,
    aclAllowed: true,
    connected: true,
    classification: 'connected',
  })));
  return {
    exactTarget: true,
    target: {
      ...initializer.TARGET_IDENTITY,
      instanceId: INSTANCE_ID,
    },
    hbaVerified: true,
    hbaPolicyAttestation: hbaEvidence(),
    hbaDatabases: databases,
    hbaHandshakes,
    aclVerified: true,
    runtimeAcl: {
      database: admin.TARGET.database,
      role: admin.TARGET.runtime,
      exact: true,
      connect: true,
      create: false,
      temp: false,
      superuser: false,
      createdb: false,
      createrole: false,
    },
    guards: 60,
    protectedTables: 30,
    fingerprint: {
      version: 3,
      masterTablesEvaluated: 30,
      baselineVerified: true,
      baselineSha256: BASELINE_SHA,
      sha256: candidate ? CANDIDATE_SHA : BASELINE_SHA,
      ...(candidate ? {
        candidateSha256: CANDIDATE_SHA,
        candidateExtensionVersion: initializer.EXTENSION_VERSION,
        tableDeltas: { laminado_specifications: 1 },
      } : {}),
    },
  };
}

function gates(events, { before = {}, after = {} } = {}) {
  return {
    assertBeforeWriteGate: async () => { events.push('before-gate'); return { ...gateEvidence('before'), ...before }; },
    assertAfterWriteGate: async () => { events.push('after-gate'); return { ...gateEvidence('after'), ...after }; },
  };
}

function expected() {
  return { instanceId: INSTANCE_ID, baselineFingerprintSha256: BASELINE_SHA };
}

function createFakeDatabase() {
  const state = { rows: [], statements: [], lockTail: Promise.resolve() };
  const client = () => {
    let releaseLock;
    let held = false;
    let transactionRow = null;
    return {
      async query(sql, params = []) {
        const statement = String(sql).trim();
        state.statements.push(statement);
        if (statement.startsWith('BEGIN')) return { rowCount: null, rows: [] };
        if (statement === initializer.ADVISORY_LOCK) {
          const previous = state.lockTail;
          let unlock;
          state.lockTail = new Promise((resolve) => { unlock = resolve; });
          await previous;
          releaseLock = unlock;
          held = true;
          return { rowCount: null, rows: [] };
        }
        if (statement.startsWith('LOCK TABLE')) return { rowCount: null, rows: [] };
        if (statement === initializer.SLOT_QUERY) {
          const rows = state.rows.filter((row) => row.is_active === true || row.is_catalog_master === true);
          return { rowCount: rows.length, rows: structuredClone(rows) };
        }
        if (statement === initializer.COLLISION_QUERY) {
          const rows = state.rows.filter((row) => row.code === params[0] || row.output_pti_code.toUpperCase() === String(params[1]).toUpperCase());
          return { rowCount: rows.length, rows: structuredClone(rows) };
        }
        if (statement === initializer.INSERT_QUERY) {
          const row = { id: state.rows.length + 1, code: params[0], output_pti_code: params[1], is_active: true, is_catalog_master: true };
          state.rows.push(row);
          transactionRow = row;
          return { rowCount: 1, rows: [structuredClone(row)] };
        }
        if (statement === 'COMMIT' || statement === 'ROLLBACK') {
          if (statement === 'ROLLBACK' && transactionRow) state.rows = state.rows.filter((row) => row !== transactionRow);
          if (held) releaseLock();
          held = false;
          return { rowCount: null, rows: [] };
        }
        if (statement.startsWith('SET LOCAL')) return { rowCount: null, rows: [] };
        throw new Error(`Unexpected SQL in fake DB: ${statement}`);
      },
    };
  };
  return { state, client };
}

test('occupied active non-master slot aborts before any DML and rolls back', async () => {
  const db = createFakeDatabase();
  db.state.rows.push({ id: 2, code: 'TEST_ONLY_EXISTING', output_pti_code: 'TEST_ONLY_EXISTING_PTI', is_active: true, is_catalog_master: false });
  const events = [];
  await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates(events), expected: expected() }),
    { code: 'LAMINADO_SINGLETON_SLOT_OCCUPIED' });
  assert.equal(db.state.statements.includes(initializer.INSERT_QUERY), false);
  assert.deepEqual(events, ['before-gate']);
  assert.equal(db.state.rows.length, 1);
  assert.equal(db.state.statements.at(-1), 'ROLLBACK');
});

test('an inactive existing master blocks creation before DML', async () => {
  const db = createFakeDatabase();
  db.state.rows.push({ id: 3, code: 'TEST_ONLY_DRAFT_MASTER', output_pti_code: 'TEST_ONLY_DRAFT_PTI', is_active: false, is_catalog_master: true });
  await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates([]), expected: expected() }),
    { code: 'LAMINADO_SINGLETON_SLOT_OCCUPIED' });
  assert.equal(db.state.statements.includes(initializer.INSERT_QUERY), false);
});

test('empty slot inserts exactly one active TEST_ONLY catalog master', async () => {
  const db = createFakeDatabase();
  const events = [];
  const result = await initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates(events), expected: expected() });
  assert.equal(result.inserted.is_active, true);
  assert.equal(result.inserted.is_catalog_master, true);
  assert.equal(db.state.rows.length, 1);
  assert.deepEqual(events, ['before-gate', 'after-gate']);
  assert.ok(db.state.statements.includes('BEGIN ISOLATION LEVEL SERIALIZABLE'));
  assert.ok(db.state.statements.includes('LOCK TABLE public.laminado_specifications IN EXCLUSIVE MODE'));
  assert.equal(db.state.statements.filter((item) => item === initializer.INSERT_QUERY).length, 1);
});

test('concurrent fake clients serialize on the deterministic transaction-lock harness', async () => {
  const db = createFakeDatabase();
  const run = () => initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates([]), expected: expected() });
  const results = await Promise.allSettled([run(), run()]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(results.filter((item) => item.status === 'rejected' && item.reason.code === 'LAMINADO_SINGLETON_SLOT_OCCUPIED').length, 1);
  assert.equal(db.state.rows.length, 1);
  assert.equal(db.state.statements.filter((item) => item === initializer.INSERT_QUERY).length, 1);
});

test('repeating the initializer after success is mutation-free and fails closed', async () => {
  const db = createFakeDatabase();
  const first = await initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates([]), expected: expected() });
  const insertCountBeforeRetry = db.state.statements.filter((item) => item === initializer.INSERT_QUERY).length;
  await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates([]), expected: expected() }),
    { code: 'LAMINADO_SINGLETON_SLOT_OCCUPIED' });
  assert.equal(first.inserted.is_catalog_master, true);
  assert.equal(db.state.rows.length, 1);
  assert.equal(db.state.statements.filter((item) => item === initializer.INSERT_QUERY).length, insertCountBeforeRetry);
});

test('a post-insert gate failure rolls back the one candidate row', async () => {
  const db = createFakeDatabase();
  const failingGates = {
    assertBeforeWriteGate: async () => gateEvidence('before'),
    assertAfterWriteGate: async () => { throw Object.assign(new Error('fingerprint mismatch'), { code: 'FINGERPRINT_MISMATCH' }); },
  };
  await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: failingGates, expected: expected() }),
    { code: 'FINGERPRINT_MISMATCH' });
  assert.equal(db.state.rows.length, 0);
  assert.equal(db.state.statements.at(-1), 'ROLLBACK');
});

test('missing HBA evidence, 59 guards, or a wrong target abort before DML', async () => {
  const cases = [
    { override: { hbaPolicyAttestation: undefined }, code: 'LAMINADO_V4_HBA_EVIDENCE_INVALID' },
    { override: { guards: 59 }, code: 'LAMINADO_V4_GUARD_EVIDENCE_INVALID' },
    { override: { target: { ...initializer.TARGET_IDENTITY, instanceId: INSTANCE_ID, database: 'sistema_enterprise' } }, code: 'LAMINADO_V4_TARGET_EVIDENCE_INVALID' },
  ];
  for (const { override, code } of cases) {
    const db = createFakeDatabase();
    await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates([], { before: override }), expected: expected() }), { code });
    assert.equal(db.state.statements.includes(initializer.INSERT_QUERY), false);
    assert.equal(db.state.statements.at(-1), 'ROLLBACK');
  }
});

test('baseline and runtime ACL evidence must match the pinned target exactly', async () => {
  const cases = [
    { before: { fingerprint: { ...gateEvidence('before').fingerprint, baselineVerified: false } }, code: 'LAMINADO_V4_FINGERPRINT_EVIDENCE_INVALID' },
    { before: { fingerprint: { ...gateEvidence('before').fingerprint, sha256: 'c'.repeat(64) } }, code: 'LAMINADO_V4_BASELINE_FINGERPRINT_MISMATCH' },
    { before: { runtimeAcl: { ...gateEvidence('before').runtimeAcl, role: 'traceflow_app_local' } }, code: 'LAMINADO_V4_ACL_EVIDENCE_INVALID' },
  ];
  for (const { before, code } of cases) {
    const db = createFakeDatabase();
    await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates([], { before }), expected: expected() }), { code });
    assert.equal(db.state.statements.includes(initializer.INSERT_QUERY), false);
  }
});

test('candidate fingerprint must differ from baseline and contain only the one expected row delta', async () => {
  for (const badFingerprint of [
    { ...gateEvidence('after').fingerprint, sha256: BASELINE_SHA, candidateSha256: BASELINE_SHA },
    { ...gateEvidence('after').fingerprint, tableDeltas: { laminated_specifications: 1, materials: 1 } },
    { ...gateEvidence('after').fingerprint, tableDeltas: { laminated_specifications: 2 } },
  ]) {
    const db = createFakeDatabase();
    await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), gates: gates([], { after: { fingerprint: badFingerprint } }), expected: expected() }),
      { code: 'LAMINADO_V4_CANDIDATE_FINGERPRINT_INVALID' });
    assert.equal(db.state.rows.length, 0);
    assert.equal(db.state.statements.at(-1), 'ROLLBACK');
  }
});

test('fixture identities are TEST_ONLY while controlled business values stay canonical', () => {
  assert.equal(initializer.assertFixture(fixture()), true);
  const invalid = fixture();
  invalid.output_product_name = 'Rollo Laminado';
  assert.throws(() => initializer.assertFixture(invalid), { code: 'LAMINADO_V4_FIXTURE_INVALID' });

  const invalidType = fixture();
  invalidType.lamination_type = 'TEST_ONLY_COATING';
  assert.throws(() => initializer.assertFixture(invalidType), { code: 'LAMINADO_V4_FIXTURE_INVALID' });

  const invalidUnit = fixture();
  invalidUnit.expected_output_unit = 'TEST_ONLY_ROLLO';
  assert.throws(() => initializer.assertFixture(invalidUnit), { code: 'LAMINADO_V4_FIXTURE_INVALID' });
});

test('missing target, guard and fingerprint gates fail before BEGIN', async () => {
  const db = createFakeDatabase();
  await assert.rejects(initializer.initializeLaminadoMasterSlotV4({ client: db.client(), fixture: fixture(), expected: expected() }),
    { code: 'LAMINADO_V4_GATE_REQUIRED' });
  assert.equal(db.state.statements.includes('BEGIN ISOLATION LEVEL SERIALIZABLE'), false);
});
