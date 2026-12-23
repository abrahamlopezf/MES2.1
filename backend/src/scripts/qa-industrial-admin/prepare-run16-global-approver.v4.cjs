'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const run16 = require('./prepare-run16-operational-fixture');
const v2seed = require('./industrial-certification-baseline-extension.v2.seed.cjs');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v4 = require('./industrial-role-baseline-extension.v4.cjs');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');

async function guards(client) {
  const result = await client.query(`SELECT count(*)::int AS count FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgname LIKE 'trg_qa_no_%'`);
  if (Number(result.rows[0]?.count) !== 60) throw new Error('Exactly 60 active industrial QA guards are required.');
  return 60;
}

function assertSnapshot(actual, expected) {
  if (v3.canonicalJson(actual) !== v3.canonicalJson(expected)) throw new Error('Full protected row hashes differ from the exact sealed baseline.');
}

async function assertLiveV4(client, env, chain, { exactAcl = true } = {}) {
  await admin.assertTarget(client, env);
  await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: exactAcl });
  await guards(client);
  const sealed = chain || v4.readV4({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const snapshot = await v2seed.snapshot(client, run16.loadSealedEvidence(env).baseline);
  assertSnapshot(snapshot.operationalV3, sealed.document.after.operationalV3);
  assertSnapshot(snapshot.historicalV2, sealed.document.after.historicalV2);
  const actor = await client.query(`SELECT u.id,u.username,u.email,u.role_id,u.is_active,u.must_change_password,
    r.code,r.name,r.description,r.level,r.is_system,r.is_active AS role_active,r.area_id,r.subarea_id,r.deleted_at
    FROM public.users u JOIN public.roles r ON r.id=u.role_id WHERE u.id=$1`, [sealed.document.account.id]);
  const row = actor.rows[0];
  if (actor.rowCount !== 1 || row.username !== v4.USERNAME || row.email !== v4.EMAIL || row.is_active !== true ||
      row.must_change_password !== false || Number(row.role_id) !== Number(sealed.document.role.id) || row.code !== v4.ROLE.code ||
      row.role_active !== true || row.area_id != null || row.subarea_id != null || row.deleted_at != null ||
      !Number.isInteger(row.level) || row.level !== sealed.document.role.level || row.name !== sealed.document.role.name ||
      row.description !== sealed.document.role.description || row.is_system !== sealed.document.role.is_system) throw new Error('Sealed global approver identity differs from live QA.');
  return snapshot;
}

function writeOnce(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// The v3 extension is the current operating baseline. Verify every protected
// row hash in both projections, as well as the live identity, ACL and guards.
async function verifySealedV3TargetAndBaseline(client, env, parent, sealed) {
  await admin.assertTarget(client, env);
  await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
  const guardCount = await guards(client);
  const snapshot = await v2seed.snapshot(client, sealed.baseline);
  assertSnapshot(snapshot.operationalV3, parent.finalOperatingFingerprint);
  assertSnapshot(snapshot.historicalV2, parent.document.extensionEvidence.historicalV2.after);
  return { snapshot, guardCount };
}

async function preflight() {
  const env = transition.loadProtectedConfig();
  const parent = v3.readAndVerifyExtensionChainV3({ localDataDir: process.env.LOCALAPPDATA, expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const sealed = run16.loadSealedEvidence(env);
  const client = await admin.openTargetConnection(env);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { snapshot, guardCount } = await verifySealedV3TargetAndBaseline(client, env, parent, sealed);
    await client.query('ROLLBACK');
    return { verified: true, database: admin.TARGET.database, guards: guardCount,
      fingerprint: snapshot.operationalV3.globalMasterDataSha256, parentFileSha256: parent.fileSha256 };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end().catch(() => {}); }
}

async function provision({ commit = false } = {}) {
  if (!commit) throw new Error('Explicit --commit is required for RUN-16 global approver provisioning.');
  const env = transition.loadProtectedConfig();
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  const relative = path.relative(workspace, root);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) || /[\\/]OneDrive(?:[\\/]|$)/i.test(root)) throw new Error('Protected store must be outside the workspace and OneDrive.');
  const credentialFile = path.join(root, v4.CREDENTIAL_FILE);
  const finalFile = path.join(root, v4.FILE);
  const pendingFile = `${finalFile}.pending`;
  for (const file of [credentialFile, finalFile, pendingFile]) if (fs.existsSync(file)) throw new Error('Existing v4 artifacts require review; no overwrite is allowed.');
  const parent = v3.readAndVerifyExtensionChainV3({ localDataDir: process.env.LOCALAPPDATA, expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const sealed = run16.loadSealedEvidence(env);
  const password = crypto.randomBytes(32).toString('base64url');
  const passwordHash = await bcrypt.hash(password, 12);
  const client = await admin.openTargetConnection(env);
  let open = false, commitAttempted = false, committed = false, credentialCreated = false, pendingCreated = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-global-approver-v4'))");
    for (const { table } of MASTER_DATA_TABLES) await client.query(`LOCK TABLE public."${table}" IN SHARE MODE`);
    const { snapshot: before, guardCount: guardBefore } = await verifySealedV3TargetAndBaseline(client, env, parent, sealed);
    const collision = await client.query(`SELECT (SELECT count(*) FROM public.roles WHERE code=$1)::int AS roles,
      (SELECT count(*) FROM public.users WHERE username=$2 OR email=$3)::int AS users`, [v4.ROLE.code, v4.USERNAME, v4.EMAIL]);
    if (Number(collision.rows[0]?.roles) !== 0 || Number(collision.rows[0]?.users) !== 0) throw new Error('Global role or actor already exists; no existing identity will be changed.');
    const roleResult = await client.query(`INSERT INTO public.roles(name,code,description,is_system,is_active,area_id,subarea_id,level,created_at,updated_at)
      VALUES($1,$2,$3,TRUE,TRUE,NULL,NULL,$4,NOW(),NOW()) RETURNING *`, [v4.ROLE.name, v4.ROLE.code, v4.ROLE.description, v4.ROLE.level]);
    const role = { id: Number(roleResult.rows[0].id), ...Object.fromEntries(Object.keys(v4.ROLE).map((key) => [key, roleResult.rows[0][key]])), deleted_at: roleResult.rows[0].deleted_at ?? null };
    v4.assertRole(role);
    const user = await client.query(`INSERT INTO public.users(first_name,last_name,email,username,password_hash,role_id,is_active,must_change_password,created_at,updated_at)
      VALUES('QA TEST_ONLY','RUN-16 global approver',$1,$2,$3,$4,TRUE,FALSE,NOW(),NOW()) RETURNING id,role_id,is_active,must_change_password`, [v4.EMAIL, v4.USERNAME, passwordHash, role.id]);
    const actor = user.rows[0];
    if (user.rowCount !== 1 || Number(actor.role_id) !== Number(role.id) || !actor.is_active || actor.must_change_password !== false) throw new Error('New TEST_ONLY actor failed its insert postcondition.');
    const after = await v2seed.snapshot(client, sealed.baseline);
    v4.assertTransition(before, after, role);
    const guardAfter = await guards(client);
    await admin.assertTarget(client, env);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    const document = v4.seal({ format: 'traceflow-industrial-role-extension', version: 4, status: 'SEALED',
      parentFileSha256: parent.fileSha256, target: { ...TARGET_IDENTITY, instanceId: env.DB_TEST_INSTANCE_ID },
      role, account: { id: Number(actor.id), roleId: Number(role.id), username: v4.USERNAME, email: v4.EMAIL, testOnly: true },
      before: { historicalV2: before.historicalV2, operationalV3: before.operationalV3 },
      after: { historicalV2: after.historicalV2, operationalV3: after.operationalV3 }, guards: { before: guardBefore, after: guardAfter },
      transaction: { isolation: 'SERIALIZABLE', insertOnly: true, permissionLinksInserted: 0, existingRowsChanged: false }, createdAt: new Date().toISOString() });
    v4.assertDocument(document, parent, env.DB_TEST_INSTANCE_ID);
    writeOnce(credentialFile, `QA_USERNAME=${v4.USERNAME}\nQA_PASSWORD=${password}\nQA_ROLE=${v4.ROLE.code}\nDB_TEST_INSTANCE_ID=${env.DB_TEST_INSTANCE_ID}\n`); credentialCreated = true;
    writeOnce(pendingFile, JSON.stringify(document, null, 2) + '\n'); pendingCreated = true;
    commitAttempted = true;
    await client.query('COMMIT'); open = false; committed = true;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await assertLiveV4(client, env, { document });
    const stored = await client.query('SELECT password_hash FROM public.users WHERE id=$1', [actor.id]);
    if (stored.rowCount !== 1 || !(await bcrypt.compare(password, stored.rows[0].password_hash))) throw new Error('New actor credential failed read-only verification.');
    await client.query('COMMIT'); open = false;
    fs.linkSync(pendingFile, finalFile); fs.unlinkSync(pendingFile);
    return { committed, target: admin.TARGET.database, roleId: role.id, userId: actor.id, seal: document.artifactSeal.payloadSha256, guards: 60 };
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    if (!commitAttempted) {
      if (pendingCreated) fs.unlinkSync(pendingFile);
      if (credentialCreated) fs.unlinkSync(credentialFile);
    } else error.message = `Commit attempted; preserve protected pending artifacts and inspect read-only before any retry. ${error.message}`;
    throw error;
  } finally { await client.end().catch(() => {}); }
}

if (require.main === module) {
  if (process.argv.length !== 3 || !['--commit', '--preflight'].includes(process.argv[2])) {
    process.stderr.write('Usage: node prepare-run16-global-approver.v4.cjs --preflight|--commit\n'); process.exitCode = 2;
  } else (process.argv[2] === '--preflight' ? preflight() : provision({ commit: true })).then((result) => process.stdout.write(JSON.stringify(result) + '\n'))
    .catch((error) => { process.stderr.write(`V4 failed closed: ${transition.redactCredentialValues(error.message)}\n`); process.exitCode = 1; });
}

module.exports = { guards, assertSnapshot, verifySealedV3TargetAndBaseline, preflight, assertLiveV4, provision };
