'use strict';

const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const transition = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const v4 = require('../../backend/src/scripts/qa-industrial-admin/industrial-role-baseline-extension.v4.cjs');
const { assertLiveV4 } = require('../../backend/src/scripts/qa-industrial-admin/prepare-run16-global-approver.v4.cjs');

async function industrialGlobalSetupV4() {
  const env = transition.loadProtectedConfig();
  const chain = v4.readV4({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const client = await admin.openTargetConnection(env);
  let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await assertLiveV4(client, env, chain);
    await client.query('ROLLBACK'); open = false;
  } finally {
    if (open) await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  }
}

module.exports = industrialGlobalSetupV4;
module.exports.industrialGlobalSetupV4 = industrialGlobalSetupV4;
