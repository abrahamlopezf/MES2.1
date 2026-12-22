'use strict';

// Read-only final-state verification. --seal writes a new local evidence file only.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const extension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const { readIndustrialQaEnv, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readRun11Bindings } = require('./run11-visible-runner.v2.cjs');
const { assertRun11FollowupOperationConsumesRemainder } = require('./run11-partial-consumption.v2.cjs');

const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const number = (value) => value == null ? NaN : Number(value);
const one = (rows, label) => { assert.equal(rows.length, 1, `Expected one ${label}`); return rows[0]; };
const index = (rows, field, value) => one(rows.filter((row) => number(row[field]) === number(value)), field);
const check = (condition, label) => assert.ok(condition, label);

function validateEvidence({ fixture, orders, items, lots, inventory, movements, wip, traces, links, traceMovements }) {
  const first = index(orders, 'id', fixture.order.id);
  const follow = one(orders.filter((row) => number(row.id) !== number(first.id)), 'follow-up order');
  check(orders.length === 2 && first.uuid === fixture.order.uuid && first.order_number === fixture.order.orderNumber &&
    [first, follow].every((row) => String(row.notes || '').startsWith(`${fixture.namespace}; TEST_ONLY`)) &&
    String(follow.notes).includes('RUN11 FOLLOWUP OPERATION 2') &&
    number(first.requesting_area_id) === number(follow.requesting_area_id), 'Namespaced order identities and area');
  const boundItems = [...fixture.order.items].sort((a, b) => a.id - b.id);
  check(boundItems.length === 2 && items.length === 3 && lots.length === 2 && inventory.length === 1, 'Exact fixture scope');
  const firstItem = index(items, 'id', boundItems[0].id);
  const pending = index(items, 'id', boundItems[1].id);
  const next = one(items.filter((row) => number(row.order_id) === number(follow.id)), 'follow-up item');
  const materialId = number(fixture.material.id);
  check([firstItem, pending, next].every((item) => number(item.material_id) === materialId && number(item.requested_quantity) === 250) &&
    number(firstItem.order_id) === number(first.id) && number(pending.order_id) === number(first.id) &&
    number(firstItem.lote_id) === number(boundItems[0].lotId) && number(pending.lote_id) === number(boundItems[1].lotId) &&
    number(next.lote_id) === number(pending.lote_id), 'Exact ODC allocation');
  const children = [firstItem, next];
  check(children.every((item) => item.child_qr_code && item.child_qr_id) &&
    firstItem.child_qr_id !== next.child_qr_id && firstItem.child_qr_code !== next.child_qr_code, 'Distinct child QR');
  for (const item of children) {
    const lot = index(lots, 'id', item.lote_id);
    const boundLot = index(fixture.lots, 'id', item.lote_id);
    check(lot.qr_code === boundLot.qrCode && lot.folio === boundLot.folio && number(lot.material_id) === materialId &&
      number(lot.initial_amount) === 250 && number(lot.available_amount) === 0 && lot.is_active === false, 'Lot integrity');
    const record = index(wip, 'qr_code_id', item.child_qr_id);
    const child = index(traces, 'qr_code_id', item.child_qr_id);
    const parent = index(traces, 'qr_code_id', lot.qr_id);
    const link = one(links.filter((row) => number(row.child_qr_code_id) === number(item.child_qr_id)), 'child division link');
    const receipt = one(traceMovements.filter((row) => number(row.qr_code_id) === number(item.child_qr_id) && row.movement_type === 'RECEPCION_AREA'), 'child receipt');
    check(number(record.material_id) === materialId && number(record.lote_id) === number(lot.id) && number(record.amount) === 250 &&
      number(record.area_id) === number(first.requesting_area_id) && number(child.material_id) === materialId &&
      number(child.quantity_current) === 250 && number(child.current_area_id) === number(first.requesting_area_id) &&
      number(link.parent_traceable_item_id) === number(parent.id) && number(link.child_traceable_item_id) === number(child.id) &&
      number(link.parent_qr_code_id) === number(lot.qr_id) && link.link_type === 'DIVISION' &&
      number(link.quantity_used) === 250 && number(link.quantity_generated) === 250 && number(link.scrap_quantity) === 0 &&
      number(receipt.traceable_item_id) === number(child.id) && number(receipt.quantity) === 250 && number(receipt.balance_after) === 250 &&
      number(receipt.to_area_id) === number(first.requesting_area_id), 'WIP and genealogy conservation');
  }
  check(wip.length === 2 && links.length === 2, 'No duplicate WIP or division links');
  const binding = { orderId: first.id, lotLines: boundItems.map((item) => ({ orderItemId: item.id, lotId: item.lotId,
    qrCode: index(fixture.lots, 'id', item.lotId).qrCode, quantityKg: item.requestedKg })) };
  const mapOrder = (order) => ({ ...order, items: items.filter((item) => number(item.order_id) === number(order.id))
    .map((item) => ({ ...item, child_qr: { qr_code: item.child_qr_code } })) });
  const firstMovement = one(movements.filter((row) => number(row.consumption_order_id) === number(first.id)), 'first debit');
  // Reconstructed from final persisted rows. The visible runner separately verifies the intermediate state.
  const result = assertRun11FollowupOperationConsumesRemainder({ binding,
    firstState: { childQr: firstItem.child_qr_code, movementIds: [number(firstMovement.id)] },
    firstOrder: mapOrder(first), followupOrder: mapOrder(follow), followupItemId: next.id,
    lots, inventory: inventory[0], movements, traceability: JSON.stringify(children.map((item) => item.child_qr_code)) });
  check(number(firstItem.fulfilled_quantity) === 250 && number(pending.fulfilled_quantity) === 0 &&
    movements.every((row) => number(row.inventory_id) === number(inventory[0].id)) &&
    number(movements.reduce((sum, row) => sum + number(row.quantity_change), 0)) === -500, 'Mass balance and debit inventory');
  return { result, firstOrderId: first.id, followupOrderId: follow.id, itemIds: children.map((item) => item.id),
    lotIds: lots.map((lot) => lot.id), wipIds: wip.map((row) => row.id), linkIds: links.map((row) => row.id),
    receiptIds: traceMovements.filter((row) => row.movement_type === 'RECEPCION_AREA').map((row) => row.id) };
}

async function readSnapshot(env, fixture) {
  const client = await admin.openTargetConnection(env);
  let transaction = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transaction = true;
    await admin.assertTarget(client, env);
    const query = async (sql, args) => (await client.query(sql, args)).rows;
    const orders = await query(`SELECT id, uuid, order_number, status, requesting_area_id, notes FROM public.consumption_orders
      WHERE id = $1 OR notes = $2 ORDER BY id`, [fixture.order.id, `${fixture.namespace}; TEST_ONLY RUN11 FOLLOWUP OPERATION 2`]);
    const orderIds = orders.map((row) => row.id);
    const items = await query(`SELECT i.id, i.order_id, i.material_id, i.lote_id, i.requested_quantity, i.fulfilled_quantity,
      i.child_qr_id, q.qr_code AS child_qr_code FROM public.consumption_order_items i
      LEFT JOIN public.qr_codes q ON q.id = i.child_qr_id WHERE i.order_id = ANY($1::integer[]) ORDER BY i.id`, [orderIds]);
    const lots = await query(`SELECT l.id, l.material_id, l.folio, l.qr_id, l.initial_amount, l.available_amount, l.is_active,
      q.qr_code FROM public.lotes l LEFT JOIN public.qr_codes q ON q.id = l.qr_id WHERE l.id = ANY($1::integer[]) ORDER BY l.id`, [fixture.lots.map((row) => row.id)]);
    const inventory = await query('SELECT id, material_id, amount FROM public.inventories WHERE material_id = $1 ORDER BY id', [fixture.material.id]);
    const movements = await query(`SELECT id, inventory_id, type, quantity_change, consumption_order_id, consumption_order_item_id
      FROM public.inventory_movements WHERE consumption_order_id = ANY($1::integer[]) OR consumption_order_item_id = ANY($2::integer[]) ORDER BY id`, [orderIds, items.map((row) => row.id)]);
    const childIds = items.filter((row) => row.child_qr_id != null).map((row) => row.child_qr_id);
    const qrIds = [...childIds, ...lots.map((row) => row.qr_id)];
    const wip = await query(`SELECT id, material_id, lote_id, qr_code_id, area_id, amount FROM public.wip_inventories
      WHERE qr_code_id = ANY($1::integer[]) ORDER BY id`, [childIds]);
    const traces = await query(`SELECT id, qr_code_id, material_id, current_area_id, quantity_current FROM public.traceable_items
      WHERE qr_code_id = ANY($1::integer[]) ORDER BY id`, [qrIds]);
    const links = await query(`SELECT id, parent_traceable_item_id, child_traceable_item_id, parent_qr_code_id, child_qr_code_id,
      link_type, quantity_used, quantity_generated, scrap_quantity FROM public.traceability_links
      WHERE child_qr_code_id = ANY($1::integer[]) ORDER BY id`, [childIds]);
    const traceMovements = await query(`SELECT id, traceable_item_id, qr_code_id, movement_type, quantity, balance_after, to_area_id
      FROM public.traceability_movements WHERE qr_code_id = ANY($1::integer[]) ORDER BY id`, [childIds]);
    const result = validateEvidence({ fixture, orders, items, lots, inventory, movements, wip, traces, links, traceMovements });
    await admin.assertTarget(client, env);
    return result;
  } finally {
    if (transaction) await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  }
}

function writeOnce(local, fixture, payload) {
  const store = path.join(local, 'TraceFlow', 'qa-industrial');
  const realStore = fs.realpathSync(store);
  const expectedStore = path.resolve(os.homedir(), 'AppData', 'Local', 'TraceFlow', 'qa-industrial');
  check(realStore.toLowerCase() === expectedStore.toLowerCase(), 'Protected store must be the canonical local store');
  const destination = path.join(realStore, `run11-final-evidence-${fixture.executionKey}.json`);
  const body = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`);
  const fd = fs.openSync(destination, 'wx', 0o600);
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(fs.readFileSync(destination).equals(body), 'Evidence readback mismatch');
  return { file: destination, sha256: hash(body) };
}

async function main() {
  const args = process.argv.slice(2);
  check(args.length === 0 || (args.length === 1 && args[0] === '--seal'), 'Only --seal is supported');
  const local = process.env.LOCALAPPDATA;
  check(local && path.resolve(local).toLowerCase() === path.resolve(os.homedir(), 'AppData', 'Local').toLowerCase(), 'Canonical LOCALAPPDATA required');
  const env = readIndustrialQaEnv(local);
  const instanceId = readIndustrialExpectedInstanceId(local);
  const chain = extension.readAndVerifyExtensionChain({ localDataDir: local, expectedInstanceId: instanceId });
  check(chain?.version === 2, 'Verified v2 RUN11 binding chain required');
  const artifact = readRun11Bindings(path.join(local, 'TraceFlow', 'qa-industrial'), instanceId, chain.fileSha256);
  await industrialGlobalSetup();
  const result = await readSnapshot(env, artifact.document.fixture);
  await industrialGlobalSetup();
  const payload = { format: 'traceflow-run11-final-readonly-evidence-v1', verifiedAt: new Date().toISOString(),
    target: { database: 'sistema_enterprise_qa_industrial_disposable', instanceId }, executionKey: artifact.document.fixture.executionKey,
    bindingSha256: artifact.fileSha256, extensionSha256: chain.fileSha256, globalGateBeforeAndAfter: true,
    evidenceKind: 'FINAL_PERSISTED_STATE', result };
  const envelope = { ...payload, payloadSha256: hash(Buffer.from(JSON.stringify(payload))) };
  const sealed = args.includes('--seal') ? writeOnce(local, artifact.document.fixture, envelope) : null;
  process.stdout.write(`${JSON.stringify({ verified: true, sealed, payloadSha256: envelope.payloadSha256 })}\n`);
}

if (require.main === module) main().catch((error) => {
  process.stderr.write(`RUN11 evidence verification failed (${error.code || 'CHECK_FAILED'}): ${error.name === 'AssertionError' ? error.message : 'protected details withheld'}\n`);
  process.exitCode = 1;
});

module.exports = { validateEvidence };
