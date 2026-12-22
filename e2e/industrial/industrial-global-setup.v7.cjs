'use strict';
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const transition = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const v7 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run04-05-fixture-extension.v7.cjs');
const v4 = require('../../backend/src/scripts/qa-industrial-admin/industrial-role-baseline-extension.v4.cjs');
const seed = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.seed.cjs');
const run16 = require('../../backend/src/scripts/qa-industrial-admin/prepare-run16-operational-fixture');
const { guards, assertSnapshot } = require('../../backend/src/scripts/qa-industrial-admin/prepare-run16-global-approver.v4.cjs');
async function assertLiveV7(client, env, chain) {
  const sealed = chain || v7.readV7({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  await admin.assertTarget(client, env);
  await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
  await guards(client);
  const snapshot = await seed.snapshot(client, run16.loadSealedEvidence(env).baseline);
  assertSnapshot(snapshot.historicalV2, sealed.document.after.historicalV2);
  assertSnapshot(snapshot.operationalV3, sealed.document.after.operationalV3);
  const expected = sealed.parent.parent.parent.parent.document;
  const { rows } = await client.query(`SELECT u.id,u.username,u.email,u.role_id,u.is_active,u.must_change_password,r.code,r.name,r.description,r.level,r.is_system,r.is_active AS role_active,r.area_id,r.subarea_id,r.deleted_at FROM public.users u JOIN public.roles r ON r.id=u.role_id WHERE u.id=$1`, [expected.account.id]);
  const r = rows[0];
  if (rows.length !== 1 || r.username !== v4.USERNAME || r.email !== v4.EMAIL || r.is_active !== true || r.must_change_password !== false ||
      Number(r.role_id) !== Number(expected.role.id) || r.code !== v4.ROLE.code || r.role_active !== true || r.area_id != null || r.subarea_id != null ||
      r.deleted_at != null || r.level !== expected.role.level || r.name !== expected.role.name || r.description !== expected.role.description ||
      r.is_system !== expected.role.is_system) throw new Error('Sealed global approver identity differs from live QA.');
  return snapshot;
}
async function industrialGlobalSetupV7() {
  const env = transition.loadProtectedConfig(), chain = v7.readV7({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const client = await admin.openTargetConnection(env); let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'"); await assertLiveV7(client, env, chain);
    await client.query('ROLLBACK'); open = false;
  } finally { if (open) await client.query('ROLLBACK').catch(() => {}); await client.end().catch(() => {}); }
}
module.exports = industrialGlobalSetupV7;
module.exports.assertLiveV7 = assertLiveV7;
