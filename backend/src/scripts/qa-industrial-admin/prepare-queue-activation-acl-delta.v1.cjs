'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const { QUEUE_ACTIVATION_ACL_PLAN } = require('./industrial-queue-activation-acl.v1.cjs');
const { assertLiveV5 } = require('../../../../e2e/industrial/industrial-global-setup.v5.cjs');

const ROLE = 'traceflow_test_disposable_app';
const TABLE = 'extruder_queues';
const COLUMNS = QUEUE_ACTIVATION_ACL_PLAN.updateColumns[TABLE];
function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: 'QUEUE_ACTIVATION_ACL_DELTA_INVALID' });
}

async function missingGrants(client) {
  const { rows } = await client.query(`SELECT a.attname AS column_name,
    has_column_privilege($1,c.oid,a.attnum,'UPDATE') AS present
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND c.relname=$2 AND a.attname=ANY($3::text[]) ORDER BY a.attname`, [ROLE, TABLE, COLUMNS]);
  check(rows.length === COLUMNS.length && new Set(rows.map(r => r.column_name)).size === COLUMNS.length &&
    rows.every(r => COLUMNS.includes(r.column_name) && typeof r.present === 'boolean'), 'Queue columns are missing or ambiguous.');
  const columns = rows.filter(r => !r.present).map(r => r.column_name).sort();
  return columns.length ? [{ privilege: 'UPDATE', table: TABLE, columns }] : [];
}

function grantSql(grant) {
  check(grant?.privilege === 'UPDATE' && grant.table === TABLE && Array.isArray(grant.columns) && grant.columns.length > 0 &&
    new Set(grant.columns).size === grant.columns.length && grant.columns.every(c => COLUMNS.includes(c)), 'Grant exceeds the approved queue columns.');
  return `GRANT UPDATE (${grant.columns.join(',')}) ON TABLE public.${TABLE} TO ${ROLE}`;
}

async function run(commit) {
  check(typeof commit === 'boolean' && admin.TARGET.runtime === ROLE, 'Explicit mode and exact runtime role required.');
  const env = transition.loadProtectedConfig();
  const chain = v5.readV5({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  const relative = path.relative(workspace, root);
  check(relative.startsWith(`..${path.sep}`) && !/[\\/]OneDrive(?:[\\/]|$)/i.test(root), 'Invalid protected store.');
  const pending = path.join(root, 'queue-activation-acl-delta.v1.json.pending');
  const final = path.join(root, 'queue-activation-acl-delta.v1.json');
  check(!fs.existsSync(pending) && !fs.existsSync(final), 'Existing delta evidence requires inspection.');
  const client = await admin.openTargetConnection(env);
  let open = false, pendingCreated = false, commitAttempted = false;
  try {
    await client.query(commit ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    if (commit) await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-admin'))");
    const before = await assertLiveV5(client, env, chain, { exactAcl: false });
    const grants = await missingGrants(client);
    check(grants.length > 0, 'No missing queue activation privileges.');
    const statements = grants.map(grantSql);
    if (!commit) {
      await client.query('ROLLBACK'); open = false;
      return { verified: true, committed: false, guards: 60, grants };
    }
    for (const sql of statements) await client.query(sql);
    const after = await assertLiveV5(client, env, chain, { exactAcl: true });
    check(JSON.stringify(before) === JSON.stringify(after) && (await missingGrants(client)).length === 0,
      'Protected fingerprint or queue ACL did not verify.');
    const document = { format: 'traceflow-queue-activation-acl-delta-v1', target: admin.TARGET.database,
      instanceId: env.DB_TEST_INSTANCE_ID, role: ROLE, guards: 60, grants,
      baselineFileSha256: chain.fileSha256, fingerprint: after.operationalV3.globalMasterDataSha256, createdAt: new Date().toISOString() };
    const bytes = Buffer.from(JSON.stringify(document, null, 2) + '\n');
    const fd = fs.openSync(pending, 'wx', 0o600); pendingCreated = true;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    commitAttempted = true;
    await client.query('COMMIT'); open = false;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await assertLiveV5(client, env, chain, { exactAcl: true });
    check((await missingGrants(client)).length === 0, 'Committed queue ACL differs.');
    await client.query('ROLLBACK'); open = false;
    fs.linkSync(pending, final); fs.unlinkSync(pending);
    return { committed: true, guards: 60, evidenceSha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    if (pendingCreated && !commitAttempted) fs.unlinkSync(pending);
    throw error;
  } finally { await client.end().catch(() => {}); }
}

if (require.main === module) {
  const mode = process.argv[2];
  if (!['--preflight', '--commit'].includes(mode) || process.argv.length !== 3) throw new Error('Explicit --preflight or --commit required.');
  run(mode === '--commit').then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(`Queue activation ACL delta failed closed (${error.code || 'CHECK_FAILED'}). Preserve any pending evidence.`); process.exitCode = 1;
  });
}
module.exports = { run, missingGrants, grantSql };
