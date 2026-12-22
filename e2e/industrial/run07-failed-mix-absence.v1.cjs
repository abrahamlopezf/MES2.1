'use strict';
const { createHash } = require('node:crypto');
const { TARGET_IDENTITY, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
function check(ok, message) { if (!ok) throw Object.assign(new Error(message), { code:'RUN07_FAILED_MIX_UNSAFE' }); }
function validateNoMixCounts(counts) {
  const keys = ['preparations','inputs','queues'];
  check(counts && Object.keys(counts).length === keys.length && keys.every(key => counts[key] != null && Number(counts[key]) === 0),
    'A preparation, input or queue already exists. Failed MIX cannot be resumed.');
}
async function proveNoMix({ namespace, formulaIds, containers, receipts, childQrIds }) {
  check(typeof namespace === 'string' && namespace.startsWith('TFQA-CERT-EXT-V2-') && formulaIds.length === 2 &&
    new Set(formulaIds.map(Number)).size === 2 && containers.length === 2 && new Set(containers.map(c => Number(c.id))).size === 2 &&
    receipts.length === 6 && childQrIds.length === 6 && new Set(childQrIds.map(Number)).size === 6, 'Exact failed MIX scope is required.');
  const env = readIndustrialQaEnv(), config = admin.connectionConfig(env);
  check(config.database === TARGET_IDENTITY.database && config.host === TARGET_IDENTITY.host && Number(config.port) === TARGET_IDENTITY.port &&
    config.user === TARGET_IDENTITY.owner && config.ssl === false, 'Recovery configuration differs.');
  const client = await admin.openTargetConnection(env); let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    const identity = (await client.query(`SELECT current_database() AS database, current_user AS role, host(inet_server_addr()) AS host,
      inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
    check(identity?.database === TARGET_IDENTITY.database && identity.role === TARGET_IDENTITY.owner && identity.owner === TARGET_IDENTITY.owner &&
      identity.host === TARGET_IDENTITY.host && Number(identity.port) === TARGET_IDENTITY.port && identity.marker === TARGET_IDENTITY.marker &&
      identity.instance_id === env.DB_TEST_INSTANCE_ID, 'Recovery target differs.');
    const counts = (await client.query(`SELECT
      (SELECT count(*) FROM public.process_preparations WHERE formula_id=ANY($1::integer[]) OR destination_qr_code_id=ANY($2::integer[])
        OR strpos(coalesce(notes,''),$3)>0) AS preparations,
      (SELECT count(*) FROM public.process_preparation_inputs WHERE source_qr_code_id=ANY($4::integer[]) OR source_lote_id=ANY($5::integer[])) AS inputs,
      (SELECT count(*) FROM public.extruder_queues WHERE formula_id=ANY($1::integer[]) OR consumption_order_qr_id=ANY($6::text[])
        OR strpos(coalesce(notes,''),$3)>0) AS queues`, [formulaIds.map(Number),containers.map(c=>Number(c.id)),namespace,
      childQrIds.map(Number),receipts.map(r=>Number(r.lotId)),containers.map(c=>c.code)])).rows[0];
    validateNoMixCounts(counts);
    const result = { instanceId:identity.instance_id, namespace, formulaIds:formulaIds.map(Number),
      containerIds:containers.map(c=>Number(c.id)), childQrIds:childQrIds.map(Number), counts };
    await client.query('COMMIT'); open = false;
    return Object.freeze({ ...result, sha256:createHash('sha256').update(JSON.stringify(result)).digest('hex') });
  } catch (error) { if (open) await client.query('ROLLBACK').catch(()=>{}); throw error; }
  finally { await client.end().catch(()=>{}); }
}
module.exports = { validateNoMixCounts, proveNoMix };
