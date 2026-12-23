'use strict';

// Transaction core for the next append-only QA industrial extension. The
// caller must connect with the protected migrator configuration and provide
// target/guard/fingerprint gates. This module never creates its own fallback
// connection and is not invoked by normal application or test entry points.

const CONTRACT_VERSION = 4;
const EXTENSION_VERSION = 'laminado-master-slot-v4';
const TABLE = 'public.laminado_specifications';
const ALLOWED_LAMINATION_TYPES = Object.freeze(['EXTRUSION_COATING', 'MONOCAPA', 'BICAPA', 'BOPP_FILM', 'PAPEL_KRAFT']);
const ADVISORY_LOCK = "SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-laminado-master-v4'))";
const SLOT_QUERY = `SELECT id,is_active,is_catalog_master
  FROM ${TABLE}
 WHERE is_active=TRUE OR is_catalog_master=TRUE
 ORDER BY id FOR UPDATE`;
const COLLISION_QUERY = `SELECT id FROM ${TABLE}
 WHERE code=$1 OR UPPER(output_pti_code)=UPPER($2)
 ORDER BY id FOR UPDATE`;
const INSERT_QUERY = `INSERT INTO ${TABLE}
  (code,output_pti_code,configuration_status,is_catalog_master,name,description,lamination_type,
   target_width_cm,coating_grammage_g_per_m2,output_product_name,expected_output_quantity,
   expected_output_unit,standard_output_meters,standard_waste_percentage,cost_transformation_index,
   loom_roll_requirements,is_active,created_at,updated_at)
 VALUES($1,$2,'ACTIVA',TRUE,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,TRUE,NOW(),NOW())
 RETURNING *`;
const admin = require('./apply-admin');
const TARGET_IDENTITY = Object.freeze({
  database: admin.TARGET.database,
  host: admin.TARGET.host,
  port: admin.TARGET.port,
  runtimeRole: admin.TARGET.runtime,
  migratorRole: admin.TARGET.migrator,
  profile: admin.TARGET.profile,
  marker: admin.TARGET.marker,
  databaseOwner: admin.TARGET.migrator,
});

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function assertFixture(fixture) {
  const testOnlyFields = ['code', 'output_pti_code', 'name', 'description', 'output_product_name'];
  const requirements = fixture?.loom_roll_requirements;
  if (!fixture || fixture.testOnly !== true || fixture.is_active !== true || fixture.is_catalog_master !== true ||
      !/^TEST_ONLY_[A-Z0-9_-]+$/i.test(String(fixture.code || '')) ||
      !/^TEST_ONLY_[A-Z0-9_-]+$/i.test(String(fixture.output_pti_code || '')) ||
      testOnlyFields.some((field) => typeof fixture[field] !== 'string' || !fixture[field].toUpperCase().includes('TEST_ONLY')) ||
      !ALLOWED_LAMINATION_TYPES.includes(fixture.lamination_type) || fixture.expected_output_unit !== 'ROLLO' ||
      !Number.isFinite(Number(fixture.target_width_cm)) || Number(fixture.target_width_cm) <= 0 ||
      !Number.isFinite(Number(fixture.coating_grammage_g_per_m2)) || Number(fixture.coating_grammage_g_per_m2) < 0 ||
      !Number.isFinite(Number(fixture.expected_output_quantity)) || Number(fixture.expected_output_quantity) <= 0 ||
      !Number.isFinite(Number(fixture.standard_output_meters)) || Number(fixture.standard_output_meters) <= 0 ||
      !Number.isFinite(Number(fixture.standard_waste_percentage)) || Number(fixture.standard_waste_percentage) < 0 || Number(fixture.standard_waste_percentage) > 100 ||
      !Number.isFinite(Number(fixture.cost_transformation_index)) || Number(fixture.cost_transformation_index) < 0 ||
      !requirements || typeof requirements !== 'object' || Array.isArray(requirements) ||
      !Array.isArray(requirements.allowed_bom_ids) || requirements.allowed_bom_ids.length === 0 ||
      requirements.allowed_bom_ids.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) <= 0) ||
      (requirements.notes != null && (!String(requirements.notes).toUpperCase().includes('TEST_ONLY')))) {
    fail('LAMINADO_V4_FIXTURE_INVALID', 'Versioned Laminado v4 fixture must be explicitly TEST_ONLY and active master.');
  }
  return true;
}

function assertRequiredGates(gates, expected) {
  for (const name of ['assertBeforeWriteGate', 'assertAfterWriteGate']) {
    if (typeof gates?.[name] !== 'function') fail('LAMINADO_V4_GATE_REQUIRED', `${name} must verify target, 60 guards, ACL and fingerprint.`);
  }
  if (!/^[a-f0-9-]{36}$/i.test(String(expected?.instanceId || '')) || !/^[a-f0-9]{64}$/i.test(String(expected?.baselineFingerprintSha256 || ''))) {
    fail('LAMINADO_V4_EXPECTATION_REQUIRED', 'The verified QA instance ID and v3 baseline SHA-256 are required.');
  }
}

function validateGateEvidence(evidence, { phase, expected }) {
  if (!evidence || evidence.exactTarget !== true || !evidence.target ||
      Object.entries({ ...TARGET_IDENTITY, instanceId: expected.instanceId }).some(([key, value]) => evidence.target[key] !== value)) {
    fail('LAMINADO_V4_TARGET_EVIDENCE_INVALID', `${phase} gate did not prove the exact authorized target and instance.`);
  }
  if (evidence.hbaVerified !== true ||
      admin.validateHbaPolicyAttestation(evidence.hbaPolicyAttestation).length !== 0 ||
      !Array.isArray(evidence.hbaDatabases) || !Array.isArray(evidence.hbaHandshakes) ||
      admin.validateConnectionHandshakeResults(evidence.hbaDatabases, evidence.hbaHandshakes, evidence.hbaPolicyAttestation).length !== 0) {
    fail('LAMINADO_V4_HBA_EVIDENCE_INVALID', `${phase} gate did not prove the effective authorized HBA policy and handshakes.`);
  }
  const acl = evidence.runtimeAcl;
  if (evidence.aclVerified !== true || !acl || acl.database !== TARGET_IDENTITY.database ||
      acl.role !== TARGET_IDENTITY.runtimeRole || acl.exact !== true || acl.connect !== true ||
      acl.create !== false || acl.temp !== false || acl.superuser !== false || acl.createdb !== false || acl.createrole !== false) {
    fail('LAMINADO_V4_ACL_EVIDENCE_INVALID', `${phase} gate did not prove the exact least-privilege runtime ACL.`);
  }
  if (evidence.guards !== 60 || evidence.protectedTables !== 30) {
    fail('LAMINADO_V4_GUARD_EVIDENCE_INVALID', `${phase} gate must prove exactly 60 active guards on 30 protected tables.`);
  }
  const fingerprint = evidence.fingerprint;
  if (!fingerprint || fingerprint.version !== 3 || fingerprint.baselineVerified !== true ||
      fingerprint.baselineSha256 !== expected.baselineFingerprintSha256 ||
      !/^[a-f0-9]{64}$/i.test(String(fingerprint.sha256 || '')) || fingerprint.masterTablesEvaluated !== 30) {
    fail('LAMINADO_V4_FINGERPRINT_EVIDENCE_INVALID', `${phase} gate did not prove the pinned v3 fingerprint and 30-table contract.`);
  }
  if (phase === 'before' && fingerprint.sha256 !== expected.baselineFingerprintSha256) {
    fail('LAMINADO_V4_BASELINE_FINGERPRINT_MISMATCH', 'Pre-write fingerprint differs from the pinned v3 baseline.');
  }
  if (phase === 'after') {
    const deltas = fingerprint.tableDeltas;
    if (fingerprint.sha256 === expected.baselineFingerprintSha256 ||
        fingerprint.candidateExtensionVersion !== EXTENSION_VERSION ||
        fingerprint.candidateSha256 !== fingerprint.sha256 ||
        !deltas || Object.keys(deltas).length !== 1 || Number(deltas.laminado_specifications) !== 1) {
      fail('LAMINADO_V4_CANDIDATE_FINGERPRINT_INVALID', 'Post-write fingerprint must differ from v3 baseline only by the v4 Laminado specification row.');
    }
  }
  return evidence;
}

async function assertSlotAndIdentityVacant(client, fixture) {
  const slot = await client.query(SLOT_QUERY);
  if (slot.rowCount !== 0) fail('LAMINADO_SINGLETON_SLOT_OCCUPIED', 'An active or master Laminado specification already occupies the canonical slot; no rows were written.');
  const collision = await client.query(COLLISION_QUERY, [fixture.code, fixture.output_pti_code]);
  if (collision.rowCount !== 0) fail('LAMINADO_FIXTURE_IDENTITY_COLLISION', 'A Laminado TEST_ONLY code or output PTI already exists; existing rows are never reused.');
  return true;
}

async function initializeLaminadoMasterSlotV4({ client, fixture, gates, expected } = {}) {
  if (!client || typeof client.query !== 'function') fail('LAMINADO_V4_CLIENT_REQUIRED', 'A caller-supplied protected QA migrator client is required.');
  assertFixture(fixture);
  assertRequiredGates(gates, expected);
  let transactionOpen = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    transactionOpen = true;
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query(ADVISORY_LOCK);
    validateGateEvidence(await gates.assertBeforeWriteGate(client), { phase: 'before', expected });
    await client.query(`LOCK TABLE ${TABLE} IN EXCLUSIVE MODE`);
    await assertSlotAndIdentityVacant(client, fixture);

    const result = await client.query(INSERT_QUERY, [
      fixture.code,
      fixture.output_pti_code,
      fixture.name,
      fixture.description,
      fixture.lamination_type,
      fixture.target_width_cm,
      fixture.coating_grammage_g_per_m2,
      fixture.output_product_name,
      fixture.expected_output_quantity,
      fixture.expected_output_unit,
      fixture.standard_output_meters,
      fixture.standard_waste_percentage,
      fixture.cost_transformation_index,
      JSON.stringify(fixture.loom_roll_requirements),
    ]);
    if (result.rowCount !== 1 || result.rows?.[0]?.is_active !== true || result.rows?.[0]?.is_catalog_master !== true) {
      fail('LAMINADO_V4_INSERT_CONTRACT_INVALID', 'The insert must return exactly one active canonical master row.');
    }

    validateGateEvidence(await gates.assertAfterWriteGate(client, result.rows[0]), { phase: 'after', expected });
    await client.query('COMMIT');
    transactionOpen = false;
    return Object.freeze({ version: EXTENSION_VERSION, contractVersion: CONTRACT_VERSION, inserted: result.rows[0] });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

module.exports = {
  CONTRACT_VERSION,
  EXTENSION_VERSION,
  TABLE,
  ALLOWED_LAMINATION_TYPES,
  ADVISORY_LOCK,
  SLOT_QUERY,
  COLLISION_QUERY,
  INSERT_QUERY,
  TARGET_IDENTITY,
  assertFixture,
  assertRequiredGates,
  validateGateEvidence,
  assertSlotAndIdentityVacant,
  initializeLaminadoMasterSlotV4,
};
