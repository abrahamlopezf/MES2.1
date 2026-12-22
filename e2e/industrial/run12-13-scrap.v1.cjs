'use strict';

// Dedicated industrial QA lanes. All measurements are synthetic TEST_ONLY
// observations. No physical scale or production certification is implied.
const { canonicalJson, payloadSha256, sealBinding } = require('./run07-production-change.visible.v3.cjs');
const { TARGET_IDENTITY, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');

const UI_ORIGIN = 'http://127.0.0.1:5174';
const API_ORIGIN = 'http://127.0.0.1:4001';
const CONTRACT = Object.freeze({
  // The sealed PTIs have 1 kg gross and 0.1 kg spool tare. The backend
  // resolves their net standard to 0.9 kg per piece.
  'RUN-12': Object.freeze({ path: '/api/extrusion/rack/scan', inputKg: 250, pieces: 100, goodKg: 90, scrapKg: 10, remainingKg: 150 }),
  'RUN-13': Object.freeze({ path: '/api/extrusion/scrap', inputKg: 250, pieces: 200, goodKg: 180, scrapKg: 0.25, remainingKg: 69.75 }),
});

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function requireThat(value, code, message) { if (!value) fail(code, message); }
function equalNumber(value, expected) { return value != null && Number.isFinite(Number(value)) && Math.abs(Number(value) - expected) < 0.0001; }
function data(body) {
  let value = body;
  for (let i = 0; i < 4 && value && !Array.isArray(value) && value.data !== undefined; i++) value = value.data;
  return value;
}
function positiveId(value) { return Number.isSafeInteger(Number(value)) && Number(value) > 0; }
function sourceScenario(chain) { return chain?.document?.extensionEvidence?.scenarios?.run07; }
function formulaFor(scenario, runId) { return runId === 'RUN-12' ? scenario?.source : scenario?.target; }

function sealPreparedBinding(prepared, chain, expectedInstanceId) {
  const binding = sealBinding({ ...prepared, status: 'SEALED', testOnly: true, marker: 'TEST_ONLY',
    provenance: 'TEST_ONLY_SYNTHETIC', ...(prepared.runId === 'RUN-12' ? { rackId: Number(prepared.rackIds?.[0]) } : {}) });
  assertBinding(binding, chain, expectedInstanceId);
  return binding;
}

// This binding is sealed by the provisioner after its independent application
// readbacks. The runner additionally checks all operational identities live.
function assertBinding(binding, chain, expectedInstanceId) {
  const spec = CONTRACT[binding?.runId];
  const scenario = sourceScenario(chain);
  const formula = formulaFor(scenario, binding?.runId);
  const evidence = chain?.document?.extensionEvidence;
  requireThat(spec && chain?.version === 3 && chain?.chainVersion === 3 && chain?.document?.status === 'SEALED' &&
    evidence?.guards?.before === 60 && evidence?.guards?.after === 60 && scenario?.status === 'FIXTURE_ONLY_NOT_EXECUTED',
  'SCRAP_CHAIN_INVALID', 'A verified sealed v3 chain with 60 guards is required.');
  requireThat(binding?.status === 'SEALED' && binding?.testOnly === true && binding?.marker === 'TEST_ONLY' &&
    binding?.artifactSeal?.algorithm === 'sha256' && binding.artifactSeal.payloadSha256 === payloadSha256(binding),
  'SCRAP_BINDING_INVALID', 'The protected TEST_ONLY binding seal is invalid.');
  requireThat(expectedInstanceId && chain.document.target?.instanceId === expectedInstanceId &&
    Object.entries({ database: TARGET_IDENTITY.database, host: TARGET_IDENTITY.host, port: TARGET_IDENTITY.port,
      marker: TARGET_IDENTITY.marker, instanceId: expectedInstanceId }).every(([k, v]) => binding.target?.[k] === v) &&
    binding.chainFileSha256 === chain.fileSha256,
  'SCRAP_TARGET_MISMATCH', 'The binding does not match the industrial QA instance and sealed chain.');
  requireThat(typeof binding.namespace === 'string' && binding.namespace === `${scenario.fixtureNamespace}-${binding.runId}-PREP` &&
    binding.executionKey === scenario.executionKey && binding.provenance === 'TEST_ONLY_SYNTHETIC' &&
    ['shiftSessionId', 'supervisorUserId', 'extruderId', 'formulaId', 'ptiProductId', 'preparationId', 'queueId', 'containerTraceableId'].every((k) => positiveId(binding[k])) &&
    typeof binding.mixtureQr === 'string' && binding.mixtureQr.length > 0 &&
    Number(binding.extruderId) === Number(scenario.extruderId) && Number(binding.formulaId) === Number(formula?.formulaId) &&
    Number(binding.ptiProductId) === Number(formula?.ptiProductId) && equalNumber(binding.initialKg, spec.inputKg) &&
    equalNumber(binding.remainingKg, binding.runId === 'RUN-12' ? spec.inputKg : spec.inputKg - spec.goodKg) &&
    positiveId(binding.approval?.approverUserId) && Number(binding.approval?.actorUserId) === Number(binding.supervisorUserId) &&
    Number(binding.approval?.approverUserId) !== Number(binding.supervisorUserId) && Boolean(binding.approval?.approvalId) &&
    typeof binding.shiftCode === 'string' && binding.shiftCode.length > 0,
  'SCRAP_BINDING_FIXTURE_INVALID', 'The binding must identify the exact sealed source and fresh TEST_ONLY operations.');
  if (binding.runId === 'RUN-12') {
    requireThat(positiveId(binding.rackId) && Array.isArray(binding.rackQrCodes) && binding.rackQrCodes.length === 1 &&
      typeof binding.rackQrCodes[0] === 'string' && binding.rackQrCodes[0].length > 0 &&
      Number(binding.rackIds?.[0]) === Number(binding.rackId) && Array.isArray(binding.productionEntryIds) && binding.productionEntryIds.length === 0,
    'SCRAP_RACK_BINDING_INVALID', 'RUN-12 needs one separately provisioned TEST_ONLY rack.');
  }
  if (binding.runId === 'RUN-13') requireThat(Array.isArray(binding.productionEntryIds) && binding.productionEntryIds.length > 0 &&
    binding.productionEntryIds.every(positiveId) && new Set(binding.productionEntryIds.map(Number)).size === binding.productionEntryIds.length &&
    Array.isArray(binding.rackQrCodes) && binding.rackQrCodes.length === 2 && new Set(binding.rackQrCodes).size === 2 &&
    binding.rackQrCodes.every((qr) => typeof qr === 'string' && qr.length > 0) &&
    Array.isArray(binding.rackIds) && binding.rackIds.length === 2 && binding.rackIds.every(positiveId),
  'SCRAP_PRODUCTION_BINDING_INVALID', 'RUN-13 requires the exact prior persisted production entries.');
  return spec;
}

function requestBody(binding) {
  const spec = CONTRACT[binding.runId];
  const notes = `${binding.namespace} TEST_ONLY_SYNTHETIC measurement; no physical scale reading`;
  if (binding.runId === 'RUN-12') return {
    extruder_id: Number(binding.extruderId), pti_material_id: Number(binding.ptiProductId),
    mixture_qr: binding.mixtureQr, quantity: spec.pieces, weight_kg: spec.goodKg,
    scrap_weight_kg: spec.scrapKg, scrap_reason: 'DESPERDICIO_OPERATIVO', scrap_category: 'OPERATIVA',
    shift_code: binding.shiftCode, rack_qr: binding.rackQrCodes[0], notes,
  };
  return { extruder_id: Number(binding.extruderId), mixture_qr_id: binding.mixtureQr,
    actual_weight_kg: spec.scrapKg,
    reason: 'DESPERDICIO_OPERATIVO', category: 'OPERATIVA', shift_code: binding.shiftCode, notes };
}

function assertActor(body, binding) {
  const user = data(body);
  const role = String(user?.role?.code || user?.role_code || user?.role || '').toUpperCase();
  const area = String(user?.area?.code || user?.role?.area?.code || '').toUpperCase();
  const permissions = Array.isArray(user?.permissions) ? user.permissions.map((item) => String(item).toLowerCase()) : [];
  requireThat(Number(user?.id) === Number(binding.supervisorUserId) && role === 'SUPERVISOR_EXTRUSION' &&
    area === 'EXTRUSION' && permissions.includes('qr.read'),
    'SCRAP_ACTOR_MISMATCH', 'The authenticated actor must be the bound Extrusion supervisor.');
}

function assertSnapshot(snapshot, binding, after = false) {
  const spec = CONTRACT[binding.runId];
  const shift = snapshot.shift;
  const group = snapshot.groups?.find((row) => Number(row.machine?.id) === Number(binding.extruderId));
  const queue = group?.active;
  const balance = snapshot.balance;
  requireThat(Number(shift?.id) === Number(binding.shiftSessionId) && shift?.status === 'ABIERTO' &&
    !shift?.handoff_ready_at && shift?.is_expired === false &&
    Number(shift?.supervisor_id) === Number(binding.supervisorUserId) && shift?.shift_code === binding.shiftCode && Number(queue?.id) === Number(binding.queueId) &&
    Number(queue?.shift_session_id) === Number(binding.shiftSessionId) &&
    queue?.status === 'ACTIVA' && queue?.consumption_order_qr_id === binding.mixtureQr &&
    Number(queue?.process_preparation_id) === Number(binding.preparationId) && Number(queue?.formula_id) === Number(binding.formulaId) &&
    Number(queue?.output_pti_product_id) === Number(binding.ptiProductId) && snapshot.container?.containers?.some((row) =>
      row.qr_code === binding.mixtureQr && Number(row.queue_id) === Number(binding.queueId)) &&
    Number(snapshot.trace?.traceable_item?.id) === Number(binding.containerTraceableId) &&
    balance?.mixture_qr === binding.mixtureQr && Number(balance?.preparation_id) === Number(binding.preparationId) &&
    equalNumber(balance?.batch_size_kg, spec.inputKg),
  'SCRAP_SOURCE_MISMATCH', 'The live shift, active queue, preparation, container or sealed PTI differs.');
  const entries = balance.production_entries;
  const logs = balance.scrap_logs;
  requireThat(Array.isArray(entries) && Array.isArray(logs) && Number(balance.scrap_records_count) === logs.length,
    'SCRAP_BALANCE_INCOMPLETE', 'The mass-balance response must include all persisted entries and scrap logs.');
  const expectedGood = after || binding.runId === 'RUN-13' ? spec.goodKg : 0;
  const expectedScrap = after ? spec.scrapKg : 0;
  const remaining = after ? spec.remainingKg : spec.inputKg - expectedGood;
  requireThat(equalNumber(balance.good_output_kg, expectedGood) && equalNumber(balance.actual_scrap_kg, expectedScrap) &&
    equalNumber(balance.total_scrap_kg, expectedScrap) && equalNumber(balance.remaining_mixture_kg, remaining) &&
    equalNumber(balance.unexplained_variance_kg, 0) && equalNumber(queue.container_remaining_quantity_kg, remaining) &&
    equalNumber(entries.reduce((sum, row) => sum + Number(row.net_weight_kg), 0), expectedGood) &&
    entries.reduce((sum, row) => sum + Number(row.pieces), 0) === (expectedGood ? spec.pieces : 0) &&
    entries.every((row) => row.mixture_qr === binding.mixtureQr && Number(row.queue_id) === Number(binding.queueId) &&
      Number(row.process_preparation_id) === Number(binding.preparationId)),
  'SCRAP_MASS_MISMATCH', 'Persisted output, scrap, remaining mix and mass balance do not reconcile.');
  if (!after) {
    requireThat(logs.length === 0 && Array.isArray(snapshot.logs) && snapshot.logs.length === 0 &&
      (binding.runId === 'RUN-12' ? entries.length === 0 : entries.length > 0),
      'SCRAP_SOURCE_ALREADY_USED', 'The fresh source has unexpected production or scrap records.');
    if (binding.runId === 'RUN-12') {
      const rack = snapshot.racks?.find((row) => Number(row.id) === Number(binding.rackId));
      requireThat(rack && rack.qr_code === binding.rackQrCodes[0] && rack.status === 'VACIO' &&
        equalNumber(rack.current_quantity, 0) && equalNumber(rack.max_capacity, spec.pieces) &&
        rack.available_for_active_shift === true, 'SCRAP_RACK_QR_MISMATCH', 'The exact provisioned TEST_ONLY rack must be empty and available.');
    }
    if (binding.runId === 'RUN-13') requireThat(canonicalJson(entries.map((row) => Number(row.id)).sort((a, b) => a - b)) ===
      canonicalJson(binding.productionEntryIds.map(Number).sort((a, b) => a - b)) &&
      binding.rackQrCodes.every((qr) => JSON.stringify(snapshot.trace).includes(qr)),
    'SCRAP_PRODUCTION_SOURCE_MISMATCH', 'The prior production entries must match the protected binding.');
    return;
  }
  requireThat(logs.length === 1, 'SCRAP_DUPLICATE_OR_MISSING', 'Exactly one scrap record must persist for this fresh mix.');
  const log = logs[0];
  const detailedLog = snapshot.logs?.find((row) => Number(row.id) === Number(log.id));
  requireThat(snapshot.logs?.length === 1 && detailedLog && positiveId(log.id) && log.from_mixture_qr_id === binding.mixtureQr && log.category === 'OPERATIVA' &&
    log.reason === 'DESPERDICIO_OPERATIVO' && log.actual_weight_method === 'PESAJE_DIRECTO' &&
    equalNumber(log.actual_weight_kg, spec.scrapKg) && log.estimated_weight_kg == null &&
    detailedLog.mixture_consumption_applied === true && Number(detailedLog.logged_by) === Number(binding.supervisorUserId) &&
    Number(detailedLog.weighed_by) === Number(binding.supervisorUserId) && Boolean(detailedLog.weighed_at) &&
    String(detailedLog.notes || '').includes(binding.namespace),
  'SCRAP_LOG_MISMATCH', 'The persisted synthetic measured scrap has an unexpected source or attribution.');
  if (binding.runId === 'RUN-12') {
    requireThat(snapshot.racks?.some((row) => Number(row.id) === Number(binding.rackId) && row.qr_code === binding.rackQrCodes[0] &&
      Number(row.current_pti_product_id) === Number(binding.ptiProductId) && equalNumber(row.current_quantity, spec.pieces)),
    'SCRAP_RACK_PERSISTENCE_MISMATCH', 'The exact TEST_ONLY rack did not receive the expected output.');
    const entry = entries.find((row) => Number(row.rack_id) === Number(binding.rackId));
    const event = snapshot.rackTrace?.traceability_events?.find((row) => row.event_type === 'PRODUCCION_EXTRUSION' &&
      row.entity_type === 'ExtrusionProductionEntry' && String(row.entity_id) === String(entry?.id) &&
      row.metadata?.mixture_qr === binding.mixtureQr);
    requireThat(entries.length === 1 && entry && event && Number(snapshot.rackTrace?.traceable_item?.metadata?.pti_product_id) === Number(binding.ptiProductId),
      'SCRAP_TRACEABILITY_MISMATCH', 'The rack trace must link the exact production entry, PTI and source mix.');
  } else {
    requireThat(canonicalJson(entries.map((row) => Number(row.id)).sort((a, b) => a - b)) ===
      canonicalJson(binding.productionEntryIds.map(Number).sort((a, b) => a - b)) &&
      binding.rackQrCodes.every((qr) => JSON.stringify(snapshot.trace).includes(qr)),
    'SCRAP_TRACEABILITY_MISMATCH', 'The source genealogy must retain the bound production entries and racks.');
  }
}

function createSessionClient(page, binding) {
  const runId = binding?.runId;
  requireThat(CONTRACT[runId] && page && typeof page.evaluate === 'function' && new URL(page.url()).origin === UI_ORIGIN,
    'SCRAP_ORIGIN_INVALID', 'An authenticated industrial QA application page is required.');
  const qr = encodeURIComponent(binding.mixtureQr);
  const readPaths = new Set(['/api/health/test-target', '/api/auth/me', '/api/extrusion/shifts/session/active',
    '/api/extrusion/queue', `/api/extrusion/mix/containers/${qr}`, `/api/extrusion/mass-balance/${qr}`,
    `/api/extrusion/scrap-logs?mixture_qr=${qr}&limit=200`, `/api/traceability/scan/${qr}`]);
  if (runId === 'RUN-12') {
    readPaths.add('/api/extrusion/racks');
    readPaths.add(`/api/traceability/scan/${encodeURIComponent(binding.rackQrCodes[0])}`);
  }
  let used = false;
  async function request(method, path, payload) {
    requireThat(typeof path === 'string' && path.startsWith('/api/') && !path.includes('..') && !path.includes('://'),
      'SCRAP_HTTP_SCOPE', 'Only explicit local application API paths are permitted.');
    if (method === 'POST') {
      requireThat(path === CONTRACT[runId].path && !used && payload && canonicalJson(payload) === canonicalJson(requestBody(binding)),
        'SCRAP_POST_LATCHED', 'Only one exact scenario POST is permitted.');
      used = true;
    } else requireThat(method === 'GET' && payload === undefined && readPaths.has(path), 'SCRAP_HTTP_SCOPE', 'Only exact scenario readbacks and the single scenario POST are permitted.');
    try {
      return await page.evaluate(async ({ apiOrigin, method: m, path: p, payload: body }) => {
        const { default: axiosClient } = await import('/src/api/axiosClient.js');
        try {
          const response = await axiosClient.request({ method: m, url: new URL(p, apiOrigin).toString(), ...(body === undefined ? {} : { data: body }) });
          return { status: Number(response.status), body: response.data ?? null };
        } catch (error) {
          return { status: error?.response?.status || null, body: error?.response?.data ?? null,
            transportError: error?.response ? null : String(error?.code || 'APPLICATION_REQUEST_FAILED') };
        }
      }, { apiOrigin: API_ORIGIN, method, path, payload });
    } catch { return { status: null, body: null, transportError: 'BROWSER_APPLICATION_REQUEST_FAILED' }; }
  }
  return Object.freeze({ get: (path) => request('GET', path), postOnce: (path, payload) => request('POST', path, payload) });
}

async function readSnapshot(api, binding, after = false) {
  const qr = encodeURIComponent(binding.mixtureQr);
  const paths = ['/api/extrusion/shifts/session/active', '/api/extrusion/queue',
    `/api/extrusion/mix/containers/${qr}`, `/api/extrusion/mass-balance/${qr}`,
    `/api/extrusion/scrap-logs?mixture_qr=${qr}&limit=200`, `/api/traceability/scan/${qr}`];
  if (binding.runId === 'RUN-12') paths.push('/api/extrusion/racks');
  if (after && binding.runId === 'RUN-12') paths.push(`/api/traceability/scan/${encodeURIComponent(binding.rackQrCodes[0])}`);
  const results = await Promise.all(paths.map((path) => api.get(path)));
  requireThat(results.every((r) => r.status === 200 && r.body?.success !== false), 'SCRAP_READBACK_FAILED', 'An application readback failed.');
  const values = results.map((r) => data(r.body));
  // The trace controller returns its result in `message` and a display string
  // in `data`, unlike the extrusion readback controllers.
  values[5] = results[5].body?.message;
  if (results[7]) values[7] = results[7].body?.message;
  return { shift: values[0], groups: (values[1] || []).filter((row) => Number(row.machine?.id) === Number(binding.extruderId)),
    container: values[2], balance: values[3], logs: values[4], trace: values[5],
    racks: (values[6] || []).filter((row) => Number(row.id) === Number(binding.rackId)), rackTrace: values[7] || null };
}

// The caller supplies a protected write-once journal. Once intent is recorded,
// any ambiguity is preserved and never retried or cleaned up automatically.
async function performScenario({ api, binding, chain, expectedInstanceId, journal }) {
  const spec = assertBinding(binding, chain, expectedInstanceId);
  // The application stores these inputs as direct scale readings. Do not send
  // TEST_ONLY measurements through that contract: notes do not change the
  // operational meaning of actual_weight_kg / PESAJE_DIRECTO.
  requireThat(binding.provenance !== 'TEST_ONLY_SYNTHETIC',
    'SCRAP_PHYSICAL_SCALE_PROVENANCE_REQUIRED',
    'Synthetic or unverified scrap weights cannot be persisted as direct scale readings.');
  requireThat(typeof journal === 'function', 'SCRAP_JOURNAL_REQUIRED', 'A protected execution journal is required.');
  const health = await api.get('/api/health/test-target');
  assertIndustrialTargetResponse(health.status, health.body, expectedInstanceId);
  const auth = await api.get('/api/auth/me');
  requireThat(auth.status === 200, 'SCRAP_AUTH_READ_FAILED', 'The authenticated operator could not be verified.');
  assertActor(auth.body, binding);
  const before = await readSnapshot(api, binding);
  assertSnapshot(before, binding);
  const payload = requestBody(binding);
  await journal({ event: 'INTENT', runId: binding.runId, namespace: binding.namespace, before, payload });
  const response = await api.postOnce(spec.path, payload);
  await journal({ event: 'RESPONSE', status: response.status, transportError: response.transportError || null });
  // Read back even on a non-success response, because the write may have committed.
  const after = await readSnapshot(api, binding, true);
  await journal({ event: 'READBACK', after });
  requireThat((binding.runId === 'RUN-12' ? response.status === 200 : response.status === 201) && response.body?.success === true,
    'SCRAP_RESPONSE_AMBIGUOUS', 'The operation response was not an unambiguous success. No retry is permitted.');
  assertSnapshot(after, binding, true);
  const result = response.body?.data;
  const returnedLog = binding.runId === 'RUN-12' ? result?.scrap_logged : result?.scrap_log;
  requireThat(positiveId(returnedLog?.id) && Number(returnedLog.id) === Number(after.logs[0].id) &&
    (binding.runId === 'RUN-12' ? after.balance.production_entries.some((row) => Number(row.id) === Number(returnedLog.source_production_entry_id))
      : returnedLog.source_production_entry_id == null),
    'SCRAP_SOURCE_LINK_UNVERIFIED', 'The returned source link must match the independently read persisted scrap and production.');
  await journal({ event: 'VERIFIED', runId: binding.runId, physicalEvidence: false });
  return { status: 'PASS', runId: binding.runId, provenance: 'TEST_ONLY_SYNTHETIC', physicalEvidence: false, before, after };
}

module.exports = { CONTRACT, UI_ORIGIN, API_ORIGIN, assertBinding, assertSnapshot, assertActor, requestBody,
  createSessionClient, readSnapshot, performScenario, sealPreparedBinding, canonicalJson, sealBinding };
