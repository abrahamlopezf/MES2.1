'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const { RUN07_INGRESS_ACL_PLAN: PLAN } = require('./industrial-run07-ingress-acl.v1.cjs');
const { assertLiveV5 } = require('../../../../e2e/industrial/industrial-global-setup.v5.cjs');

const ROLE = 'traceflow_test_disposable_app';
const KINDS = Object.freeze({ SELECT: 'selectColumns', INSERT: 'insertColumns', UPDATE: 'updateColumns' });
const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9_]*$/.test(value);
function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: 'RUN07_INGRESS_ACL_DELTA_INVALID' });
}

async function missingGrants(client) {
  const grants = [];
  for (const [privilege, kind] of Object.entries(KINDS)) {
    for (const [table, columns] of Object.entries(PLAN[kind])) {
      check(identifier(table) && columns.length > 0 && columns.every(identifier) && new Set(columns).size === columns.length, 'Invalid approved columns.');
      const { rows } = await client.query(`SELECT a.attname AS column_name,
        has_column_privilege($1,c.oid,a.attnum,$4) AS present
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        WHERE n.nspname='public' AND c.relname=$2 AND a.attname=ANY($3::text[]) ORDER BY a.attname`, [ROLE, table, columns, privilege]);
      check(rows.length === columns.length && new Set(rows.map(r => r.column_name)).size === columns.length &&
        rows.every(r => columns.includes(r.column_name) && typeof r.present === 'boolean'), 'Missing or ambiguous approved columns.');
      const missing = rows.filter(r => !r.present).map(r => r.column_name).sort();
      if (missing.length) grants.push({ privilege, table, columns: missing });
    }
  }
  for (const table of Object.keys(PLAN.insertColumns).sort()) {
    check(identifier(table), 'Invalid sequence table.');
    const { rows } = await client.query(`SELECT n.nspname AS schema_name,c.relname AS sequence_name,
      has_sequence_privilege($1,c.oid,'USAGE') AS present FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.oid=pg_get_serial_sequence(format('public.%I',$2::text),'id')::regclass AND c.relkind='S'`, [ROLE, table]);
    const seq = rows[0];
    check(rows.length === 1 && seq.schema_name === 'public' && identifier(seq.sequence_name) && typeof seq.present === 'boolean', 'Invalid ID sequence.');
    if (!seq.present && !grants.some(g => g.privilege === 'USAGE' && g.sequence === seq.sequence_name)) {
      grants.push({ privilege: 'USAGE', table, sequence: seq.sequence_name });
    }
  }
  return grants;
}

function grantSql(grant) {
  check(identifier(grant?.table), 'Invalid table.');
  if (grant.privilege === 'USAGE') {
    check(Object.hasOwn(PLAN.insertColumns, grant.table) && identifier(grant.sequence), 'Invalid ID sequence grant.');
    return `GRANT USAGE ON SEQUENCE public.${grant.sequence} TO ${ROLE}`;
  }
  const allowed = KINDS[grant.privilege] && PLAN[KINDS[grant.privilege]][grant.table];
  check(Array.isArray(allowed) && Array.isArray(grant.columns) && grant.columns.length > 0 &&
    new Set(grant.columns).size === grant.columns.length && grant.columns.every(c => allowed.includes(c) && identifier(c)), 'Grant exceeds approved columns.');
  return `GRANT ${grant.privilege} (${grant.columns.join(',')}) ON TABLE public.${grant.table} TO ${ROLE}`;
}

async function run(commit) {
  check(typeof commit === 'boolean' && admin.TARGET.runtime === ROLE, 'Explicit mode and exact runtime role required.');
  const env = transition.loadProtectedConfig();
  const chain = v5.readV5({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  check(path.relative(workspace, root).startsWith(`..${path.sep}`) && !/[\\/]OneDrive(?:[\\/]|$)/i.test(root), 'Invalid protected store.');
  const pending = path.join(root, 'run07-ingress-acl-delta.v1.json.pending');
  const final = path.join(root, 'run07-ingress-acl-delta.v1.json');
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
    check(grants.length > 0, 'No missing RUN07 ingress privileges.');
    const statements = grants.map(grantSql);
    if (!commit) {
      await client.query('ROLLBACK'); open = false;
      return { verified: true, committed: false, guards: 60, grants };
    }
    for (const sql of statements) await client.query(sql);
    const after = await assertLiveV5(client, env, chain, { exactAcl: true });
    check(JSON.stringify(before) === JSON.stringify(after) && (await missingGrants(client)).length === 0, 'Fingerprint or ACL did not verify.');
    const document = { format: 'traceflow-run07-ingress-acl-delta-v1', target: admin.TARGET.database,
      instanceId: env.DB_TEST_INSTANCE_ID, role: ROLE, guards: 60, grants,
      baselineFileSha256: chain.fileSha256, fingerprint: after.operationalV3.globalMasterDataSha256, createdAt: new Date().toISOString() };
    const bytes = Buffer.from(JSON.stringify(document, null, 2) + '\n');
    const fd = fs.openSync(pending, 'wx', 0o600); pendingCreated = true;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    commitAttempted = true;
    await client.query('COMMIT'); open = false;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await assertLiveV5(client, env, chain, { exactAcl: true });
    check((await missingGrants(client)).length === 0, 'Committed ingress ACL differs.');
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
  if (!['--preflight','--commit'].includes(mode) || process.argv.length !== 3) throw new Error('Explicit --preflight or --commit required.');
  run(mode === '--commit').then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(`RUN07 ingress ACL delta failed closed (${error.code || 'CHECK_FAILED'}). Preserve any pending evidence.`); process.exitCode = 1;
  });
}
module.exports = { run, missingGrants, grantSql };
