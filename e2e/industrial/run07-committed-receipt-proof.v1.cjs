'use strict';
const { createHash } = require('node:crypto');
const { TARGET_IDENTITY, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
const { matchesReceiptLot } = require('./industrial-receipt-lot-contract.v1.cjs');
function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: 'RUN07_COMMITTED_RECEIPT_UNSAFE' });
}
function validateCommitted({ namespace, materialIds, qrIdentities, quantity, locationId, actorId, priorEventIds, material, unit, lots, inventories, movements, codes, events }) {
  const materialId = Math.min(...materialIds.map(Number));
  const first = qrIdentities.slice(0, 6).sort((a, b) => a.code.localeCompare(b.code))[0];
  const folio = receiptFolio(namespace, 'RUN-07', 1);
  check(materialIds.length === 6 && new Set(materialIds.map(Number)).size === 6 && qrIdentities.length === 10 &&
    new Set(qrIdentities.map(q => Number(q.id))).size === 10 && Number(material?.id) === materialId &&
    matchesReceiptLot({ lot: lots[0], material, unit, quantity }) && lots.length === 1, 'Exact receipt material, unit or lot differs.');
  const lot = lots[0];
  check(lot.folio === folio && Number(lot.qr_id) === Number(first.id) && Number(lot.location_id) === Number(locationId) &&
    Number(lot.user_id) === Number(actorId) && Number(lot.initial_amount) === Number(quantity) &&
    String(lot.notes || '').includes(namespace) && Number(lot.unit_cost) === 0 && Number(lot.total_cost) === 0,
  'The persisted lot differs from the journaled receipt.');
  const positive = inventories.filter(i => Number(i.amount) !== 0);
  check(positive.length === 1 && Number(positive[0].material_id) === materialId && Number(positive[0].amount) === Number(quantity) &&
    inventories.every(i => materialIds.map(Number).includes(Number(i.material_id))), 'Inventory does not reconcile.');
  const movement = movements[0];
  check(movements.length === 1 && Number(movement.inventory_id) === Number(positive[0].id) && movement.type === 'IN' &&
    Number(movement.quantity_change) === Number(quantity) && movement.source_reference === folio &&
    Number(movement.performed_by) === Number(actorId) && String(movement.notes || '').includes(namespace), 'Receipt movement differs.');
  check(codes.length === 10 && qrIdentities.every(q => {
    const rows = codes.filter(c => Number(c.id) === Number(q.id) && c.qr_code === q.code && Number(c.batch_id) === Number(q.batchId));
    const c = rows[0];
    return rows.length === 1 && c.is_active === true && c.purpose === 'general' && c.current_area_id == null &&
      c.entity_type == null && c.entity_id == null && (Number(c.id) === Number(first.id) ? c.status === 'ACTIVE' :
      c.status === 'UNASSIGNED' && c.used_by == null && c.used_at == null);
  }), 'QR identities or states changed.');
  const receptions = events.filter(e => e.event_type === 'RECEPTION');
  check(receptions.length === 1 && Number(receptions[0].qr_code_id) === Number(first.id) && receptions[0].entity_type === 'LOTE' &&
    String(receptions[0].entity_id) === String(lot.id) && Number(receptions[0].performed_by) === Number(actorId) &&
    String(receptions[0].notes || '').includes(namespace), 'Reception event is not linked to the exact lot.');
  check(events.every(e => e.event_type === 'RECEPTION' || ['ASSIGNED', 'PRINT_PAYLOAD_RESERVED'].includes(e.event_type)),
    'Unexpected QR event exists.');
  const prior = events.filter(e => e.event_type !== 'RECEPTION').map(e => Number(e.id)).sort((a, b) => a - b);
  check(Array.isArray(priorEventIds) && JSON.stringify(prior) === JSON.stringify(priorEventIds.map(Number).sort((a, b) => a - b)),
    'QR issuance history differs from the prior absence proof.');
  return { folio, lotId: Number(lot.id), materialId, qrCode: first.code, quantity: Number(quantity), unitId: Number(unit.id),
    inventoryId: Number(positive[0].id), movementId: Number(movement.id), receptionEventId: Number(receptions[0].id) };
}
async function proveCommittedReceipt(input) {
  const env = readIndustrialQaEnv();
  const config = admin.connectionConfig(env);
  check(config.database === TARGET_IDENTITY.database && config.host === TARGET_IDENTITY.host && Number(config.port) === TARGET_IDENTITY.port &&
    config.user === TARGET_IDENTITY.owner && config.ssl === false, 'Recovery target configuration differs.');
  const client = await admin.openTargetConnection(env);
  let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    const identity = (await client.query(`SELECT current_database() AS database, current_user AS role, host(inet_server_addr()) AS host,
      inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
    check(identity?.database === TARGET_IDENTITY.database && identity.role === TARGET_IDENTITY.owner && identity.owner === TARGET_IDENTITY.owner &&
      identity.host === TARGET_IDENTITY.host && Number(identity.port) === TARGET_IDENTITY.port && identity.marker === TARGET_IDENTITY.marker &&
      identity.instance_id === env.DB_TEST_INSTANCE_ID, 'Recovery target identity differs.');
    const ids = input.qrIdentities.map(q => Number(q.id)), mats = input.materialIds.map(Number);
    const material = (await client.query('SELECT id, base_unit_id, is_active FROM public.materials WHERE id=$1', [Math.min(...mats)])).rows[0];
    const unit = (await client.query('SELECT id, code, is_active FROM public.material_units WHERE id=$1', [material?.base_unit_id])).rows[0];
    const folio = receiptFolio(input.namespace, 'RUN-07', 1);
    const lots = (await client.query(`SELECT id, material_id, qr_id, location_id, user_id, folio, initial_amount, available_amount,
      presentation_quantity, presentation_unit, notes, unit_cost, total_cost, is_active FROM public.lotes
      WHERE material_id=ANY($1::integer[]) OR qr_id=ANY($2::integer[]) OR folio=$3 OR strpos(coalesce(notes,''),$4)>0 ORDER BY id`,
    [mats, ids, folio, input.namespace])).rows;
    const inventories = (await client.query('SELECT id, material_id, amount FROM public.inventories WHERE material_id=ANY($1::integer[]) ORDER BY id', [mats])).rows;
    const movements = (await client.query(`SELECT id, inventory_id, type, quantity_change, source_reference, performed_by, notes
      FROM public.inventory_movements WHERE inventory_id=ANY($1::integer[]) OR source_reference=$2 OR strpos(coalesce(notes,''),$3)>0 ORDER BY id`,
    [inventories.map(i => Number(i.id)), folio, input.namespace])).rows;
    const codes = (await client.query(`SELECT id, qr_code, batch_id, is_active, status, purpose, current_area_id, entity_type, entity_id, used_by, used_at
      FROM public.qr_codes WHERE id=ANY($1::integer[]) ORDER BY id`, [ids])).rows;
    const events = (await client.query(`SELECT id, qr_code_id, event_type, entity_type, entity_id, performed_by, notes
      FROM public.traceability_events WHERE qr_code_id=ANY($1::integer[]) ORDER BY id`, [ids])).rows;
    const result = { instanceId: identity.instance_id, ...validateCommitted({ ...input, material, unit, lots, inventories, movements, codes, events }) };
    await client.query('COMMIT'); open = false;
    return Object.freeze({ ...result, sha256: createHash('sha256').update(JSON.stringify(result)).digest('hex') });
  } catch (error) { if (open) await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { await client.end().catch(() => {}); }
}
module.exports = { validateCommitted, proveCommittedReceipt };
