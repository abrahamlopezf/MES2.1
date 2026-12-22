'use strict';

// Incremental, column-scoped ACL transition for the sealed industrial QA.
// The only sequence grants are USAGE on the ID sequences of MIX insert tables.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const { MIX_ACL_PLAN } = require('./industrial-mix-acl.v1.cjs');
const { assertLiveV5 } = require('../../../../e2e/industrial/industrial-global-setup.v5.cjs');

const ROLE = 'traceflow_test_disposable_app';
const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9_]*$/.test(value);
function requireThat(ok, message) { if (!ok) throw Object.assign(new Error(message), { code: 'MIX_ACL_DELTA_INVALID' }); }

async function missingGrants(client) {
  const grants = [];
  for (const [kind, privilege] of [['selectColumns','SELECT'], ['insertColumns','INSERT'], ['updateColumns','UPDATE']]) {
    for (const [table, columns] of Object.entries(MIX_ACL_PLAN[kind])) {
      requireThat(identifier(table) && columns.every(identifier) && new Set(columns).size === columns.length, 'Unsafe ACL identifiers.');
      const result = await client.query(`SELECT a.attname AS column_name,
        has_column_privilege($1,c.oid,a.attnum,$4) AS present
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        WHERE n.nspname='public' AND c.relname=$2 AND a.attname=ANY($3::text[]) ORDER BY a.attname`,
      [ROLE, table, columns, privilege]);
      requireThat(result.rows.length === columns.length && result.rows.every(row => columns.includes(row.column_name) && typeof row.present === 'boolean'),
        'An approved ACL column is absent or ambiguous.');
      const missing = result.rows.filter(row => !row.present).map(row => row.column_name).sort();
      if (missing.length) grants.push({ privilege, table, columns: missing });
    }
  }
  for (const table of Object.keys(MIX_ACL_PLAN.insertColumns).sort()) {
    requireThat(identifier(table), 'Unsafe sequence owner.');
    const result = await client.query(`SELECT n.nspname AS schema_name,c.relname AS sequence_name,
      has_sequence_privilege($1,c.oid,'USAGE') AS present
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.oid=pg_get_serial_sequence(format('public.%I',$2::text),'id')::regclass AND c.relkind='S'`, [ROLE, table]);
    const row = result.rows[0];
    requireThat(result.rows.length === 1 && row.schema_name === 'public' && identifier(row.sequence_name) && typeof row.present === 'boolean',
      'An approved ID sequence is missing or outside public.');
    if (!row.present && !grants.some(g => g.privilege === 'USAGE' && g.sequence === row.sequence_name)) {
      grants.push({ privilege: 'USAGE', sequence: row.sequence_name, table });
    }
  }
  return grants;
}

function grantSql(grant) {
  if (grant.privilege === 'USAGE') {
    requireThat(identifier(grant.sequence) && Object.hasOwn(MIX_ACL_PLAN.insertColumns, grant.table), 'Invalid sequence grant.');
    return `GRANT USAGE ON SEQUENCE public.${grant.sequence} TO ${ROLE}`;
  }
  const kind = { SELECT: 'selectColumns', INSERT: 'insertColumns', UPDATE: 'updateColumns' }[grant.privilege];
  const allowed = kind && MIX_ACL_PLAN[kind][grant.table];
  requireThat(identifier(grant.table) && Array.isArray(allowed) && Array.isArray(grant.columns) &&
    grant.columns.length > 0 && new Set(grant.columns).size === grant.columns.length &&
    grant.columns.every(c => identifier(c) && allowed.includes(c)), 'Grant exceeds the versioned column plan.');
  return `GRANT ${grant.privilege} (${grant.columns.join(',')}) ON TABLE public.${grant.table} TO ${ROLE}`;
}

async function run(commit) {
  requireThat(typeof commit === 'boolean', 'Explicit mode required.');
  const env = transition.loadProtectedConfig();
  const chain = v5.readV5({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  requireThat(admin.TARGET.runtime === ROLE, 'Runtime role differs from the approved target.');
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  const relative = path.relative(workspace, root);
  requireThat(relative.startsWith(`..${path.sep}`) && !/[\\/]OneDrive(?:[\\/]|$)/i.test(root), 'Invalid protected store.');
  const pending = path.join(root, 'mix-acl-delta.v1.json.pending');
  const final = path.join(root, 'mix-acl-delta.v1.json');
  requireThat(!fs.existsSync(pending) && !fs.existsSync(final), 'Existing ACL evidence requires inspection.');
  const client = await admin.openTargetConnection(env);
  let open = false, pendingCreated = false, commitAttempted = false;
  try {
    await client.query(commit ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    if (commit) await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-admin'))");
    const before = await assertLiveV5(client, env, chain, { exactAcl: false });
    const grants = await missingGrants(client);
    requireThat(grants.length > 0, 'No missing MIX privileges; no delta may be recorded.');
    const statements = grants.map(grantSql);
    if (!commit) {
      await client.query('ROLLBACK'); open = false;
      return { verified: true, committed: false, guards: 60, grants };
    }
    for (const sql of statements) await client.query(sql);
    const after = await assertLiveV5(client, env, chain, { exactAcl: true });
    requireThat(JSON.stringify(before) === JSON.stringify(after), 'Protected fingerprint changed during ACL transition.');
    requireThat((await missingGrants(client)).length === 0, 'MIX ACL delta did not converge.');
    const document = { format: 'traceflow-mix-acl-delta-v1', target: admin.TARGET.database,
      instanceId: env.DB_TEST_INSTANCE_ID, role: ROLE, guards: 60, grants,
      baselineFileSha256: chain.fileSha256, fingerprint: after.operationalV3.globalMasterDataSha256,
      createdAt: new Date().toISOString() };
    const bytes = Buffer.from(JSON.stringify(document, null, 2) + '\n');
    const fd = fs.openSync(pending, 'wx', 0o600); pendingCreated = true;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    commitAttempted = true;
    await client.query('COMMIT'); open = false;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await assertLiveV5(client, env, chain, { exactAcl: true });
    requireThat((await missingGrants(client)).length === 0, 'Committed MIX ACL differs from the plan.');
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
    console.error(`MIX ACL delta failed closed (${error.code || 'CHECK_FAILED'}). Preserve any pending evidence.`); process.exitCode = 1;
  });
}
module.exports = { run, missingGrants, grantSql };
