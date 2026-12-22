'use strict';

// Adds one new TEST_ONLY RUN-16 incoming supervisor. It never changes an
// existing password or account and stores the generated credential only in
// the ACL-restricted local TraceFlow QA directory.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const seal = require('./seal-operating-baseline');
const { loadProfileAccounts } = require('../../../../e2e/qa-authentication/credential-parser.cjs');

const USERNAME = 'qa_run16_supervisor_extrusion_incoming';
const EMAIL = `${USERNAME}@traceflow.invalid`;
const ROLE_CODE = 'SUPERVISOR_EXTRUSION';
const AREA_CODE = 'EXTRUSION';
const CREDENTIAL_FILE = 'run16-handoff-supervisor.env';
const AUDIT_FILE = 'run16-handoff-supervisor.initialization.json';
const USER_INSERT_SQL = `INSERT INTO public.users
  (first_name,last_name,email,username,password_hash,role_id,is_active,must_change_password,created_at,updated_at)
VALUES ('QA TEST_ONLY','RUN-16 incoming', $1,$2,$3,$4,TRUE,FALSE,NOW(),NOW())
RETURNING id,role_id,is_active,must_change_password`;

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function protectedStorePaths(localAppData = process.env.LOCALAPPDATA) {
  if (!localAppData) throw new Error('LOCALAPPDATA is required for the protected TEST_ONLY supervisor credential.');
  const storePath = path.resolve(localAppData, 'TraceFlow', 'qa-industrial');
  const workspaceRoot = path.resolve(__dirname, '../../../../');
  const realStore = fs.realpathSync(storePath);
  const realWorkspace = fs.realpathSync(workspaceRoot);
    const storeStat = fs.lstatSync(storePath);
    if (!storeStat.isDirectory() || storeStat.isSymbolicLink() || isInside(realWorkspace, realStore)) {
    throw new Error('RUN-16 incoming credentials must be stored outside Git/OneDrive in the existing protected QA directory.');
  }
  const credentialsPath = path.join(realStore, CREDENTIAL_FILE);
  const auditPath = path.join(realStore, AUDIT_FILE);
  if (fs.existsSync(credentialsPath) || fs.existsSync(auditPath)) {
    throw new Error('RUN-16 incoming actor credential or audit file already exists; no overwrite or password reset is allowed.');
  }
  return Object.freeze({ storePath: realStore, credentialsPath, auditPath, workspaceRoot: realWorkspace });
}

function serializeCredential({ password, instanceId }) {
  if (typeof password !== 'string' || password.length < 32 || !/^[a-f0-9-]{36}$/i.test(String(instanceId || ''))) {
    throw new TypeError('RUN-16 incoming actor credential inputs are invalid.');
  }
  return [
    `QA_USERNAME=${USERNAME}`,
    `QA_PASSWORD=${password}`,
    `QA_ROLE=${ROLE_CODE}`,
    `QA_AREA=${AREA_CODE}`,
    `DB_TEST_INSTANCE_ID=${instanceId}`,
    'ACCOUNT_PURPOSE=TEST_ONLY_RUN16_INCOMING_SUPERVISOR',
    '',
  ].join('\n');
}

function buildAuditReport({ instanceId, userId, roleId, areaId, fingerprintBefore, fingerprintAfter, guardCount, operationId, createdAt }) {
  const payload = {
    format: 'traceflow-run16-incoming-supervisor-initialization-v1',
    operationId,
    createdAt,
    target: {
      database: admin.TARGET.database,
      host: admin.TARGET.host,
      port: admin.TARGET.port,
      marker: admin.TARGET.marker,
      instanceId,
      runtimeRole: admin.TARGET.runtime,
      migratorRole: admin.TARGET.migrator,
    },
    actor: { username: USERNAME, email: EMAIL, role: ROLE_CODE, area: AREA_CODE, userId, roleId, areaId, testOnly: true },
    credential: { file: CREDENTIAL_FILE, passwordChanged: false, existingAccountsChanged: false },
    guards: { before: guardCount, after: guardCount },
    masterData: {
      historicalBaselineV2: '992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d',
      operatingFingerprintV3Before: fingerprintBefore,
      operatingFingerprintV3After: fingerprintAfter,
      unchanged: fingerprintBefore === fingerprintAfter,
    },
    writes: ['INSERT public.users (new TEST_ONLY account only)'],
  };
  if (!payload.masterData.unchanged || guardCount !== 60) throw new Error('RUN-16 actor audit failed its guard or fingerprint postcondition.');
  const digest = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return Object.freeze({ ...payload, sha256: digest });
}

async function createIncomingSupervisor({ env = process.env, client: providedClient } = {}) {
  const protectedEnv = transition.loadProtectedConfig();
  const paths = protectedStorePaths(env.LOCALAPPDATA);
  // The RUN-16 fixture verifier validates the immutable v2 row hashes and
  // sealed v3 operating baseline on the same exact target before/after writes.
  const run16 = require('./prepare-run16-operational-fixture');
  const validateSealed = async (client) => run16.verifySealedTargetAndBaseline(client, protectedEnv, run16.loadSealedEvidence(protectedEnv));
  const ownClient = !providedClient;
  const client = providedClient || await admin.openTargetConnection(protectedEnv);
  const outgoingAccounts = loadProfileAccounts(path.join(paths.storePath, 'industrial-accounts.env'))
    .filter((account) => account.username === 'qa_release_supervisor_extrusion' && account.role === ROLE_CODE && account.area === AREA_CODE);
  if (outgoingAccounts.length !== 1) throw new Error('The protected TEST_ONLY outgoing extrusion supervisor credential is missing or ambiguous.');

  const password = crypto.randomBytes(32).toString('base64url');
  const passwordHash = await bcrypt.hash(password, 12);
  const credentialBytes = Buffer.from(serializeCredential({ password, instanceId: protectedEnv.DB_TEST_INSTANCE_ID }), 'utf8');
  let credentialCreated = false;
  let transactionOpen = false;
  let committed = false;
  try {
    const credentialFd = fs.openSync(paths.credentialsPath, 'wx', 0o600);
    credentialCreated = true;
    try { fs.writeFileSync(credentialFd, credentialBytes); fs.fsyncSync(credentialFd); }
    finally { fs.closeSync(credentialFd); }

    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    transactionOpen = true;
    const before = await validateSealed(client);
    const outgoing = await client.query(`
      SELECT u.id,u.password_hash,u.is_active,u.must_change_password,r.code AS role_code,
             r.is_active AS role_active,a.code AS area_code,a.description AS area_description
        FROM public.users u JOIN public.roles r ON r.id=u.role_id JOIN public.areas a ON a.id=r.area_id
       WHERE u.username='qa_release_supervisor_extrusion'
       FOR SHARE OF u,r,a
    `);
    if (outgoing.rowCount !== 1 || outgoing.rows[0].is_active !== true || outgoing.rows[0].must_change_password !== false ||
        outgoing.rows[0].role_code !== ROLE_CODE || outgoing.rows[0].role_active !== true ||
        outgoing.rows[0].area_code !== AREA_CODE || !String(outgoing.rows[0].area_description || '').startsWith('TEST_ONLY:') ||
        !(await bcrypt.compare(outgoingAccounts[0].password, outgoing.rows[0].password_hash))) {
      throw new Error('The existing TEST_ONLY outgoing supervisor cannot authenticate from its protected actor file.');
    }

    const collision = await client.query('SELECT count(*)::int AS count FROM public.users WHERE username=$1 OR email=$2', [USERNAME, EMAIL]);
    if (Number(collision.rows[0]?.count) !== 0) throw new Error('The RUN-16 incoming TEST_ONLY account identity already exists; no existing account will be modified.');
    const role = await client.query(`
      SELECT r.id AS role_id,r.is_active AS role_active,r.deleted_at AS role_deleted_at,
             r.area_id,a.code AS area_code,a.description AS area_description
        FROM public.roles r JOIN public.areas a ON a.id=r.area_id
       WHERE r.code=$1 AND a.code=$2
       FOR SHARE OF r,a
    `, [ROLE_CODE, AREA_CODE]);
    if (role.rowCount !== 1 || role.rows[0].role_active !== true || role.rows[0].role_deleted_at != null ||
        !String(role.rows[0].area_description || '').startsWith('TEST_ONLY:')) {
      throw new Error('An existing active TEST_ONLY SUPERVISOR_EXTRUSION role and area binding are required.');
    }

    const inserted = await client.query(USER_INSERT_SQL, [EMAIL, USERNAME, passwordHash, role.rows[0].role_id]);
    if (inserted.rowCount !== 1 || inserted.rows[0].is_active !== true || inserted.rows[0].must_change_password !== false ||
        Number(inserted.rows[0].role_id) !== Number(role.rows[0].role_id)) {
      throw new Error('The new TEST_ONLY incoming actor did not satisfy its exact insert postcondition.');
    }

    const after = await validateSealed(client);
    if (before.operatingFingerprintV3 !== after.operatingFingerprintV3 ||
        before.historicalBaselineSha256 !== after.historicalBaselineSha256 ||
        before.guardCount !== 60 || after.guardCount !== 60) {
      throw new Error('Creating the TEST_ONLY account changed Master Data or failed the 60-guard contract.');
    }
    await client.query('COMMIT');
    transactionOpen = false;
    committed = true;

    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transactionOpen = true;
    const verified = await validateSealed(client);
    const persisted = await client.query(`
      SELECT u.id,u.is_active,u.must_change_password,r.code AS role_code,a.code AS area_code
        FROM public.users u JOIN public.roles r ON r.id=u.role_id JOIN public.areas a ON a.id=r.area_id
       WHERE u.username=$1
    `, [USERNAME]);
    if (persisted.rowCount !== 1 || Number(persisted.rows[0].id) !== Number(inserted.rows[0].id) ||
        persisted.rows[0].is_active !== true || persisted.rows[0].must_change_password !== false ||
        persisted.rows[0].role_code !== ROLE_CODE || persisted.rows[0].area_code !== AREA_CODE ||
        !(await bcrypt.compare(password, (await client.query('SELECT password_hash FROM public.users WHERE id=$1', [inserted.rows[0].id])).rows[0].password_hash)) ||
        verified.operatingFingerprintV3 !== before.operatingFingerprintV3) {
      throw new Error('Post-commit TEST_ONLY incoming actor verification failed.');
    }
    const audit = buildAuditReport({
      instanceId: protectedEnv.DB_TEST_INSTANCE_ID,
      userId: Number(inserted.rows[0].id), roleId: Number(role.rows[0].role_id), areaId: Number(role.rows[0].area_id),
      fingerprintBefore: before.operatingFingerprintV3, fingerprintAfter: verified.operatingFingerprintV3,
      guardCount: verified.guardCount, operationId: crypto.randomUUID(), createdAt: new Date().toISOString(),
    });
    const auditFd = fs.openSync(paths.auditPath, 'wx', 0o600);
    try { fs.writeFileSync(auditFd, JSON.stringify(audit, null, 2) + '\n'); fs.fsyncSync(auditFd); }
    finally { fs.closeSync(auditFd); }
    await client.query('COMMIT');
    transactionOpen = false;
    return Object.freeze({
      committed,
      target: admin.TARGET.database,
      instanceId: protectedEnv.DB_TEST_INSTANCE_ID,
      actor: { username: USERNAME, role: ROLE_CODE, area: AREA_CODE, userId: Number(inserted.rows[0].id) },
      credentialFile: paths.credentialsPath,
      auditFile: paths.auditPath,
      auditSha256: audit.sha256,
      guards: verified.guardCount,
      operatingFingerprintV3: verified.operatingFingerprintV3,
      historicalBaselineV2: verified.historicalBaselineSha256,
      existingAccountsChanged: false,
      existingPasswordsChanged: false,
    });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    if (!committed && credentialCreated) fs.unlinkSync(paths.credentialsPath);
    if (committed) error.message = `RUN-16 TEST_ONLY incoming actor was inserted, but read-only verification/evidence sealing failed: ${error.message}`;
    throw error;
  } finally {
    if (ownClient && client?._connected) await client.end().catch(() => {});
  }
}

async function main() {
  try {
    const result = await createIncomingSupervisor();
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const safe = transition.redactCredentialValues(String(error?.message || 'RUN-16 incoming actor initialization failed.'));
    process.stderr.write(`RUN-16 TEST_ONLY incoming actor initialization failed closed (${error.code || 'CHECK_FAILED'}): ${safe}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  USERNAME, EMAIL, ROLE_CODE, AREA_CODE, CREDENTIAL_FILE, AUDIT_FILE,
  USER_INSERT_SQL, isInside, protectedStorePaths, serializeCredential, buildAuditReport, createIncomingSupervisor,
};
