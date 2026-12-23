'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v8 = require('./industrial-run12-fixture-extension.v8.cjs');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const { assertLiveV8 } = require('../../../../e2e/industrial/industrial-global-setup.v8.cjs');
const h = require('../../../../e2e/industrial/run06-visible-preparation-helpers.v1.cjs');

const ROLE = 'traceflow_test_disposable_app';
const TABLE = 'loom_runs';
const COLUMNS = Object.freeze(['loom_id','bom_id','warp_rack_id','weft_rack_id','weight_planned_kg',
  'total_pti_consumed_kg','rolls_produced_count','notes','updated_at']);
const FILE = 'telares-read-acl-delta.v1.json';
const HASH = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function check(ok, message, code = 'TELARES_READ_ACL_DELTA_INVALID') {
  if (!ok) throw Object.assign(new Error(message), { code });
}
function sameFingerprints(a, b) {
  return v3.canonicalJson(a.historicalV2) === v3.canonicalJson(b.historicalV2) &&
    v3.canonicalJson(a.operationalV3) === v3.canonicalJson(b.operationalV3);
}
async function readColumnAcl(client) {
  const result = await client.query(`SELECT a.attname AS column_name,
      has_column_privilege($1,c.oid,a.attnum,'SELECT') AS can_select,
      has_column_privilege($1,c.oid,a.attnum,'INSERT') AS can_insert,
      has_column_privilege($1,c.oid,a.attnum,'UPDATE') AS can_update
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND c.relname=$2 AND a.attname=ANY($3::text[])
    ORDER BY a.attname`, [ROLE, TABLE, COLUMNS]);
  check(result.rowCount === COLUMNS.length && result.rows.every(row => COLUMNS.includes(row.column_name)),
    'La proyección del modelo y las columnas de QA no coinciden.');
  return result.rows;
}
async function assertNoTableWrites(client) {
  const result = await client.query(`SELECT has_table_privilege($1,'public.loom_runs','INSERT') AS can_insert,
      has_table_privilege($1,'public.loom_runs','UPDATE') AS can_update,
      has_table_privilege($1,'public.loom_runs','DELETE') AS can_delete,
      has_table_privilege($1,'public.loom_runs','TRUNCATE') AS can_truncate`, [ROLE]);
  check(result.rowCount === 1 && Object.values(result.rows[0]).every(value => value === false),
    'Se detectó o se ampliaría un permiso de escritura en loom_runs.');
}
async function readVerified(client, env, chain, exactAcl) {
  const snapshot = await assertLiveV8(client, env, chain, { exactAcl });
  const acl = await readColumnAcl(client);
  await assertNoTableWrites(client);
  return { snapshot, acl };
}
function protectedEvidenceDirectory() {
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  check(path.relative(workspace, root).startsWith(`..${path.sep}`) && !/[\\/]OneDrive(?:[\\/]|$)/i.test(root),
    'El almacén de evidencia no está fuera del repositorio y OneDrive.');
  return root;
}
function writePending(file, payload) {
  const bytes = Buffer.from(JSON.stringify(payload, null, 2) + '\n');
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  return { bytes, sha256: HASH(bytes) };
}

async function run() {
  check(process.argv.length === 3 && process.argv[2] === '--commit', 'Modo explícito --commit requerido.');
  check(admin.TARGET.runtime === ROLE && admin.TARGET.database === 'sistema_enterprise_qa_industrial_disposable',
    'El destino o rol runtime no corresponde al QA industrial autorizado.');
  const env = transition.loadProtectedConfig();
  const chain = v8.readV8({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const directory = protectedEvidenceDirectory();
  const pending = path.join(directory, FILE + '.pending');
  const final = path.join(directory, FILE);
  check(!fs.existsSync(pending) && !fs.existsSync(final), 'Ya existe evidencia de este ajuste.');
  const release = h.acquireWriteLock();
  const client = await admin.openTargetConnection(env);
  let transactionOpen = false, commitAttempted = false, committed = false, pendingCreated = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); transactionOpen = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-admin'))");
    const before = await readVerified(client, env, chain, false);
    check(before.acl.every(row => row.can_select === false && row.can_insert === false && row.can_update === false),
      'El ACL de lectura ya estaba parcial o difiere de la prevalidación.');
    await client.query(`GRANT SELECT (${COLUMNS.join(',')}) ON TABLE public.${TABLE} TO ${ROLE}`);
    const after = await readVerified(client, env, chain, true);
    check(sameFingerprints(before.snapshot, after.snapshot), 'El fingerprint de datos cambió durante el ajuste de ACL.');
    check(after.acl.every(row => row.can_select === true && row.can_insert === false && row.can_update === false),
      'El ACL resultante no coincide con SELECT exclusivo.');

    const evidence = {
      format: 'traceflow-telares-read-acl-delta-v1', target: admin.TARGET.database,
      host: admin.TARGET.host, port: admin.TARGET.port, marker: admin.TARGET.marker,
      instanceId: env.DB_TEST_INSTANCE_ID, runtime: ROLE, table: TABLE,
      grants: [{ privilege: 'SELECT', columns: COLUMNS }],
      forbiddenWrites: ['INSERT','UPDATE','DELETE','TRUNCATE'], guards: { before: 60, after: 60 },
      baselineExtensionFileSha256: chain.fileSha256,
      historicalFingerprint: before.snapshot.historicalV2.globalMasterDataSha256,
      operationalFingerprint: before.snapshot.operationalV3.globalMasterDataSha256,
      fingerprintUnchanged: sameFingerprints(before.snapshot, after.snapshot),
      createdAt: new Date().toISOString(),
    };
    const written = writePending(pending, evidence); pendingCreated = true;
    commitAttempted = true;
    await client.query('COMMIT'); transactionOpen = false; committed = true;

    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); transactionOpen = true;
    const postCommit = await readVerified(client, env, chain, true);
    check(sameFingerprints(before.snapshot, postCommit.snapshot) &&
      postCommit.acl.every(row => row.can_select === true && row.can_insert === false && row.can_update === false),
    'La verificación posterior al commit difiere.');
    await client.query('ROLLBACK'); transactionOpen = false;
    fs.linkSync(pending, final); fs.unlinkSync(pending); pendingCreated = false;
    return { target: admin.TARGET.database, table: TABLE, columns: COLUMNS,
      guards: 60, fingerprintUnchanged: true, evidenceSha256: written.sha256 };
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    if (pendingCreated && !commitAttempted) fs.unlinkSync(pending);
    if (commitAttempted && pendingCreated) {
      error.code = 'TELARES_READ_ACL_POST_COMMIT_VERIFY_FAILED';
      error.message = committed
        ? 'La transacción de ACL quedó confirmada. Se conserva el diario .pending para conciliación y se prohíbe repetir el ajuste.'
        : 'El resultado del COMMIT no quedó confirmado. Se conserva el diario .pending para conciliación y se prohíbe repetir el ajuste.';
    }
    throw error;
  } finally {
    await client.end().catch(() => {});
    release();
  }
}

if (require.main === module) run().then(result => process.stdout.write(JSON.stringify(result) + '\n')).catch(error => {
  process.stderr.write(`Ajuste de lectura de telares detenido (${error.code || 'CHECK'}): ${error.message}\n`);
  process.exitCode = 1;
});

module.exports = { run, COLUMNS, readColumnAcl, sameFingerprints };
