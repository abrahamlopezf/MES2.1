'use strict';

// The handoff model emits id=DEFAULT on INSERT. Grant only that missing column.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const { assertLiveV5 } = require('../../../../e2e/industrial/industrial-global-setup.v5.cjs');

async function run(commit) {
  const env = transition.loadProtectedConfig();
  const chain = v5.readV5({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  const rel = path.relative(workspace, root);
  if (!rel.startsWith(`..${path.sep}`) || /[\\/]OneDrive(?:[\\/]|$)/i.test(root)) throw new Error('Invalid protected store.');
  const pending = path.join(root, 'run16-handoff-insert-id.v1.json.pending');
  const final = path.join(root, 'run16-handoff-insert-id.v1.json');
  if (fs.existsSync(pending) || fs.existsSync(final)) throw new Error('Existing ACL evidence requires inspection.');
  const client = await admin.openTargetConnection(env);
  let open = false, pendingCreated = false, commitAttempted = false;
  try {
    await client.query(commit ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    if (commit) await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-admin'))");
    const before = await assertLiveV5(client, env, chain, { exactAcl: false });
    const privilege = await client.query("SELECT has_column_privilege($1,'public.extrusion_shift_mixture_handoffs','id','INSERT') AS present", [admin.TARGET.runtime]);
    if (privilege.rows[0]?.present !== false) throw new Error('Expected missing handoff id INSERT.');
    if (!commit) { await client.query('ROLLBACK'); open = false; return { verified: true, committed: false, guards: 60 }; }
    await client.query('GRANT INSERT (id) ON TABLE public.extrusion_shift_mixture_handoffs TO traceflow_test_disposable_app');
    const after = await assertLiveV5(client, env, chain);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Fingerprint changed during ACL grant.');
    const document = { format: 'traceflow-qa-acl-delta-v1', target: admin.TARGET.database, instanceId: env.DB_TEST_INSTANCE_ID,
      operation: 'INSERT(id)', table: 'extrusion_shift_mixture_handoffs', role: admin.TARGET.runtime, guards: 60,
      baselineFileSha256: chain.fileSha256, fingerprint: after.operationalV3.globalMasterDataSha256, createdAt: new Date().toISOString() };
    const bytes = Buffer.from(JSON.stringify(document, null, 2) + '\n');
    const fd = fs.openSync(pending, 'wx', 0o600); pendingCreated = true;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    commitAttempted = true;
    await client.query('COMMIT'); open = false;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await assertLiveV5(client, env, chain);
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
  run(mode === '--commit').then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(`ACL delta failed closed (${error.code || 'CHECK_FAILED'}). Preserve any pending evidence.`); process.exitCode = 1; });
}
module.exports = { run };
