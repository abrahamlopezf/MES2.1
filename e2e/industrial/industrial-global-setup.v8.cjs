'use strict';
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const transition = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const v3 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const seed = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.seed.cjs');
const run16 = require('../../backend/src/scripts/qa-industrial-admin/prepare-run16-operational-fixture');
const { guards } = require('../../backend/src/scripts/qa-industrial-admin/prepare-run16-global-approver.v4.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
function assertSnapshot(actual, expected, name, version) {
  v3.assertCompleteSnapshot(actual, name, version);
  if (v3.canonicalJson(actual) !== v3.canonicalJson(expected)) {
    throw Object.assign(new Error('Live ' + name + ' differs from sealed V8 fingerprints.'), { code: 'RUN12_V8_FINGERPRINT_MISMATCH' });
  }
}
async function assertLiveV8(client, env, chain, { exactAcl = true } = {}) {
  const sealed = chain || v8.readV8({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  await admin.assertTarget(client, env);
  await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: exactAcl });
  await guards(client);
  const snapshot = await seed.snapshot(client, run16.loadSealedEvidence(env).baseline);
  assertSnapshot(snapshot.historicalV2, sealed.document.after.historicalV2, 'historicalV2', 2);
  assertSnapshot(snapshot.operationalV3, sealed.document.after.operationalV3, 'operationalV3', 3);
  const account = sealed.parent.parent.parent.document;
  const result = await client.query(`SELECT u.id,u.username,u.email,u.role_id,u.is_active,u.must_change_password,
    r.code,r.name,r.description,r.level,r.is_system,r.is_active AS role_active,r.area_id,r.subarea_id,r.deleted_at
    FROM public.users u JOIN public.roles r ON r.id=u.role_id WHERE u.id=$1`, [account.account.id]);
  const row = result.rows[0];
  if (result.rowCount !== 1 || row.username !== account.account.username || row.email !== account.account.email ||
      row.is_active !== true || row.must_change_password !== false || Number(row.role_id) !== Number(account.role.id) ||
      row.code !== account.role.code || row.role_active !== true || row.area_id != null || row.subarea_id != null ||
      row.deleted_at != null || row.level !== account.role.level || row.name !== account.role.name ||
      row.description !== account.role.description || row.is_system !== account.role.is_system) {
    throw Object.assign(new Error('Sealed global QA approver differs from live target.'), { code: 'RUN12_V8_APPROVER_MISMATCH' });
  }
  if (sealed.document.target?.marker !== TARGET_IDENTITY.marker) throw new Error('V8 disposable marker mismatch.');
  return snapshot;
}
async function industrialGlobalSetupV8({ exactAcl = true } = {}) {
  const env = transition.loadProtectedConfig();
  const chain = v8.readV8({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const client = await admin.openTargetConnection(env);
  let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await assertLiveV8(client, env, chain, { exactAcl });
    await client.query('ROLLBACK'); open = false;
  } finally {
    if (open) await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  }
}
module.exports = industrialGlobalSetupV8;
module.exports.assertLiveV8 = assertLiveV8;
