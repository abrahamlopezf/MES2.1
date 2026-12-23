'use strict';

const h = require('./run06-visible-preparation-helpers.v1.cjs');

function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: 'RUN07_QUEUE_ACTIVATION_UNSAFE' });
}
const same = (a, b) => Number(a) === Number(b) && Number(a) > 0;
const qrOf = row => String(row?.consumption_order_qr_id || '');
const rowsOf = group => [group?.active, ...(group?.waiting || []), ...(group?.paused || [])].filter(Boolean);

function sourceGroup(groups, queue, scenario, sessionId) {
  check(Array.isArray(groups) && same(queue?.id, queue?.id) && same(scenario?.extruderId, queue?.extruder_id) &&
    same(scenario?.source?.formulaId, queue?.formula_id) && same(sessionId, queue?.shift_session_id) && qrOf(queue),
  'Source queue is not bound to the sealed scenario and open session.');
  const groupsFound = groups.filter(g => same(g?.machine?.id, scenario.extruderId));
  check(groupsFound.length === 1, 'Source machine is missing or ambiguous.');
  const group = groupsFound[0];
  const matches = rowsOf(group).filter(r => same(r.id, queue.id) && qrOf(r) === qrOf(queue) &&
    same(r.formula_id, scenario.source.formulaId) && same(r.shift_session_id, sessionId) && same(r.extruder_id, scenario.extruderId));
  check(matches.length === 1, 'Source queue readback is missing, ambiguous or mismatched.');
  return { group, row: matches[0] };
}

function assertBefore(groups, queue, scenario, sessionId, trace) {
  const { group, row } = sourceGroup(groups, queue, scenario, sessionId);
  check(!group.active && row.status === 'EN_ESPERA' && (group.waiting || []).some(r => same(r.id, row.id)),
    'Activation would interrupt another queue or is not waiting.');
  check(!(group.paused || []).some(r => same(r.process_preparation_id, row.process_preparation_id)),
    'Activation would also change paused siblings of the preparation.');
  const c = row.actionContract;
  check(Array.isArray(row.allowed_actions) && row.allowed_actions.includes('SWITCH_QUEUE') && c?.verified === true &&
    c.route === 'POST /queue/switch' && c.allowedAction === 'SWITCH_QUEUE' &&
    c.policyVersion === 'extrusion-queue-switch-v1' && same(c.shiftSessionId, sessionId), 'Backend does not authorize this activation.');
  check(Array.isArray(trace?.traceability_events) && !trace.traceability_events.some(e => e.event_type === 'MEZCLA_CARGADA_EXTRUSORA'),
    'Source QR has missing trace evidence or was already activated.');
  return row;
}

function assertAfter(groups, queue, scenario, sessionId, trace) {
  const { group, row } = sourceGroup(groups, queue, scenario, sessionId);
  check(row.status === 'ACTIVA' && same(group.active?.id, row.id), 'Source queue did not persist as the active queue.');
  check(Array.isArray(trace?.traceability_events), 'Trace readback is unavailable.');
  const events = trace.traceability_events.filter(e => e.event_type === 'MEZCLA_CARGADA_EXTRUSORA');
  check(events.length === 1, 'Expected exactly one source activation trace event.');
  const e = events[0], m = e.metadata;
  // The scan DTO omits from_status and to_status. The independent queue readback proves ACTIVA.
  check(e.id && e.entity_type === 'ExtruderQueue' && String(e.entity_id) === String(row.id) &&
    (e.from_status == null || e.from_status === 'EN_ESPERA') && (e.to_status == null || e.to_status === 'ACTIVA') &&
    same(m?.queue_id, row.id) && same(m?.extruder_id, scenario.extruderId) &&
    same(m?.shift_session_id, sessionId) && same(m?.formula_id, scenario.source.formulaId) &&
    same(m?.process_preparation_id, row.process_preparation_id) && m?.mixture_qr === qrOf(row) && m?.source === 'ACTIVACION_MANUAL',
  'Persisted activation trace does not match the source queue.');
  return { row, eventId: e.id };
}

function assertPayload(payload, queue, shiftCode) {
  const permitted = ['queue_id', 'scrap_items', 'shift_code'];
  check(payload && Object.keys(payload).every(k => permitted.includes(k)) && same(payload.queue_id, queue.id) &&
    Array.isArray(payload.scrap_items) && payload.scrap_items.length === 0 &&
    typeof shiftCode === 'string' && payload.shift_code === shiftCode,
  'Only the source queue may be activated without purge, scrap or displacement.');
}

async function activateQueueThroughUi(processPage, { queue, scenario, sessionId, journal } = {}) {
  check(typeof journal === 'function' && new URL(processPage.url()).origin === 'http://127.0.0.1:5174',
    'A protected journal and authorized local UI are required.');
  await processPage.goto('http://127.0.0.1:5174/extrusion/board');
  const tracePath = `/api/traceability/scan/${encodeURIComponent(qrOf(queue))}`;
  const session = await h.apiGet(processPage, '/api/extrusion/shifts/session/active');
  check(same(session?.id, sessionId) && session.status === 'ABIERTO' && !session.handoff_required && !session.handoff_ready_at && !session.is_expired &&
    typeof session.shift_code === 'string', 'The bound shift is not open and eligible.');
  const groups = h.records(await h.apiGet(processPage, '/api/extrusion/queue'));
  const trace = await h.apiGet(processPage, tracePath);
  const row = assertBefore(groups, queue, scenario, sessionId, trace);
  // All machine panels remain mounted. Select the bound machine before looking for its card.
  const machine = groups.find(g => same(g?.machine?.id, scenario.extruderId)).machine;
  check(typeof machine.name === 'string' && machine.name, 'Source machine has no visible navigation label.');
  const navigation = processPage.getByRole('group', { name: 'Seleccionar extrusora' });
  const machineButton = navigation.getByRole('button').filter({ has: processPage.getByText(machine.name, { exact: true }) });
  await machineButton.first().waitFor({ state: 'visible' });
  check(await machineButton.count() === 1, 'Source machine navigation is missing or ambiguous.');
  if (await machineButton.getAttribute('aria-pressed') !== 'true') await machineButton.click();
  const panel = processPage.locator('#selected-machine-details');
  await panel.getByRole('heading', { name: machine.name, exact: true }).waitFor({ state: 'visible' });
  check(await machineButton.getAttribute('aria-pressed') === 'true', 'Source machine was not selected.');
  check(await panel.getByRole('heading', { name: machine.name, exact: true }).isVisible(), 'Source machine panel is not visible.');
  const card = panel.locator('article').filter({ has: processPage.getByText(qrOf(row), { exact: true }) });
  check(await card.count() === 1, 'Source queue card is missing or ambiguous.');
  // Formula groups with multiple entries are collapsed in a native details element.
  const details = card.locator('xpath=ancestor::details[1]');
  if (await details.count() === 1 && await details.getAttribute('open') === null) await details.locator('summary').click();
  await card.getByRole('button', { name: 'Priorizar / Activar', exact: true }).click();
  const heading = processPage.getByRole('heading', { name: 'Interrumpir Mezcla y Priorizar', exact: true });
  await heading.waitFor({ state: 'visible' });
  const modal = heading.locator('xpath=ancestor::div[contains(@class,"bg-card")][1]');
  check(await modal.getByText(qrOf(row), { exact: true }).count() === 1 &&
    await modal.getByText('Mezcla Actual (Pasará a PAUSADA)', { exact: true }).count() === 0,
  'Confirmation is not exclusively for the source queue.');
  journal({ event: 'QUEUE_ACTIVATION_DISPATCH_ARMED', operation: 'QUEUE_ACTIVATION', queueId: Number(row.id),
    extruderId: Number(scenario.extruderId), qrCode: qrOf(row), sessionId: Number(sessionId) });
  await h.performUiWrite(processPage, { pathname: '/api/extrusion/queue/switch', label: 'RUN-07 source activation',
    validatePayload: payload => assertPayload(payload, row, session.shift_code),
    action: () => modal.getByRole('button', { name: 'Confirmar e Iniciar Nueva Mezcla', exact: true }).click() });
  const after = h.records(await h.apiGet(processPage, '/api/extrusion/queue'));
  const proof = assertAfter(after, row, scenario, sessionId, await h.apiGet(processPage, tracePath));
  journal({ event: 'QUEUE_ACTIVATION_READBACK_VERIFIED', operation: 'QUEUE_ACTIVATION', queueId: Number(row.id),
    extruderId: Number(scenario.extruderId), qrCode: qrOf(row), sessionId: Number(sessionId), eventId: proof.eventId });
  return { row: proof.row };
}

module.exports = { activateQueueThroughUi, assertBefore, assertAfter, assertPayload };
