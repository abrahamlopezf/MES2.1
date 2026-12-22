'use strict';

const crypto = require('node:crypto');
const { TARGET_IDENTITY, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
function requireThat(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: 'RUN07_RECEIPT_RECOVERY_UNSAFE' });
}
function validateQrEvidence(rows, events, expected) {
  requireThat(rows.length === expected.length, 'The exact QR set changed.');
  for (const e of expected) {
    const matches = rows.filter(r => Number(r.id) === Number(e.id) && r.qr_code === e.code && Number(r.batch_id) === Number(e.batchId));
    const q = matches[0];
    requireThat(matches.length === 1 && q.is_active === true && q.status === 'UNASSIGNED' && q.purpose === 'general' &&
      Number(q.assigned_area_id) > 0 &&
      q.current_area_id == null && q.entity_type == null && q.entity_id == null && q.used_by == null && q.used_at == null,
    'A QR was used or its identity changed.');
    const history = events.filter(r => Number(r.qr_code_id) === Number(e.id));
    requireThat(history.filter(r => r.event_type === 'ASSIGNED').length === 1 &&
      history.every(r => r.entity_type == null && r.entity_id == null && Number(r.to_area_id) === Number(q.assigned_area_id) &&
        r.to_status === 'UNASSIGNED' && ((r.event_type === 'ASSIGNED' && r.from_status == null && r.from_area_id == null && r.batch_code === e.batchCode) ||
        (r.event_type === 'PRINT_PAYLOAD_RESERVED' && r.from_status === 'UNASSIGNED' && Number(r.from_area_id) === Number(q.assigned_area_id) &&
          r.event_purpose === 'thermal_qr_label'))) && history.filter(r => r.event_type === 'PRINT_PAYLOAD_RESERVED').length <= 1,
    'A QR has events beyond issuance or its single reserved preview.');
  }
}
async function proveReceiptAbsent({ namespace, materialIds, qrIdentities, folio }) {
  requireThat(typeof namespace === 'string' && namespace.startsWith('TFQA-CERT-EXT-V2-') &&
    Array.isArray(materialIds) && materialIds.length === 6 && new Set(materialIds.map(Number)).size === 6 &&
    Array.isArray(qrIdentities) && qrIdentities.length === 10 && new Set(qrIdentities.map(q => Number(q.id))).size === 10 &&
    folio === `${namespace}-TEST_ONLY-RECEIPT-01`, 'Exact RUN-07 receipt and ten QR identities are required.');
  const env = readIndustrialQaEnv();
  const config = admin.connectionConfig(env);
  requireThat(config.database === TARGET_IDENTITY.database && config.host === TARGET_IDENTITY.host &&
    Number(config.port) === TARGET_IDENTITY.port && config.user === TARGET_IDENTITY.owner && config.ssl === false,
  'Recovery connection configuration is outside industrial QA.');
  const client = await admin.openTargetConnection(env);
  let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    const identity = (await client.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
    requireThat(identity?.database === TARGET_IDENTITY.database && identity.role === TARGET_IDENTITY.owner &&
      identity.owner === TARGET_IDENTITY.owner && identity.host === TARGET_IDENTITY.host && Number(identity.port) === TARGET_IDENTITY.port &&
      identity.marker === TARGET_IDENTITY.marker && identity.instance_id === env.DB_TEST_INSTANCE_ID, 'Recovery target identity changed.');
    const ids = qrIdentities.map(q => Number(q.id));
    const qrRows = (await client.query(`SELECT id, qr_code, batch_id, is_active, status, purpose, assigned_area_id, current_area_id, entity_type, entity_id, used_by, used_at
      FROM public.qr_codes WHERE id=ANY($1::integer[]) ORDER BY id`, [ids])).rows;
    const events = (await client.query(`SELECT id, qr_code_id, event_type, entity_type, entity_id, from_status, to_status,
      from_area_id, to_area_id, metadata->>'batch_code' AS batch_code, metadata->>'purpose' AS event_purpose
      FROM public.traceability_events WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`, [ids])).rows;
    validateQrEvidence(qrRows, events, qrIdentities);
    const counts = (await client.query(`SELECT
      (SELECT count(*) FROM public.lotes WHERE qr_id=ANY($1::integer[]) OR material_id=ANY($2::integer[]) OR folio=$3 OR strpos(coalesce(notes,''),$4)>0) AS lots,
      (SELECT count(*) FROM public.traceable_items WHERE qr_code_id=ANY($1::integer[]) OR material_id=ANY($2::integer[]) OR reference_folio=$3 OR strpos(coalesce(notes,''),$4)>0) AS traceables,
      (SELECT count(*) FROM public.traceability_movements WHERE qr_code_id=ANY($1::integer[]) OR reference_folio=$3 OR strpos(coalesce(notes,''),$4)>0) AS trace_movements,
      (SELECT count(*) FROM public.traceability_events WHERE
       (qr_code_id=ANY($1::integer[]) AND event_type NOT IN ('ASSIGNED','PRINT_PAYLOAD_RESERVED')) OR strpos(coalesce(notes,''),$4)>0) AS trace_events,
      (SELECT count(*) FROM public.inventory_movements m LEFT JOIN public.inventories i ON i.id=m.inventory_id
       WHERE i.material_id=ANY($2::integer[]) OR m.source_reference=$3 OR strpos(coalesce(m.notes,''),$4)>0) AS inventory_movements,
      (SELECT count(*) FROM public.inventories WHERE material_id=ANY($2::integer[]) AND amount<>0) AS nonzero_inventory,
      (SELECT count(*) FROM public.consumption_orders WHERE strpos(coalesce(notes,''),$4)>0) AS orders`, [ids, materialIds.map(Number), folio, namespace])).rows[0];
    requireThat(counts && Object.values(counts).every(v => Number(v) === 0), 'Persisted receipt, movement, inventory or order prevents recovery.');
    const result = { instanceId: identity.instance_id, namespace, folio, counts, qrEventIds: events.map(e => Number(e.id)),
      qrIds: ids.slice().sort((a,b) => a-b) };
    await client.query('COMMIT'); open = false;
    return Object.freeze({ ...result, sha256: crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex') });
  } catch (error) { if (open) await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { await client.end().catch(() => {}); }
}
module.exports = { validateQrEvidence, proveReceiptAbsent };
