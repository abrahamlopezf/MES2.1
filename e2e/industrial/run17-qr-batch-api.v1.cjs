'use strict';

// Scoped industrial QA batch creation through the authenticated application API.
// The backend explicitly authorizes ADMIN_ALM as a QR batch coordinator.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TARGET_IDENTITY, assertIndustrialTargetResponse, readIndustrialExpectedInstanceId, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const { assertWarehouseIndustrialQrActor, assertIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const { assertAuthorizedLocalAppData } = require('./run07-production-change.provisioner.v3.cjs');
const industrialAdmin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');

const UI = 'http://127.0.0.1:5174';
const API = 'http://127.0.0.1:4001';
const used = new WeakMap();
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const NAMESPACE = new RegExp(`^TEST_ONLY:TF-RUN-(01|04|05|06|07|11|12|13)-(${UUID})((?:-[A-Z0-9]+)*)$`, 'i');
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function requireThat(value, code, message) { if (!value) fail(code, message); }
function normalized(value) { return String(value || '').trim().toUpperCase(); }
function data(body) {
  let value = body;
  for (let i = 0; i < 4 && value && !Array.isArray(value) && value.data !== undefined; i++) value = value.data;
  return value;
}
function rows(value) {
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'tokens', 'codes']) if (Array.isArray(value?.[key])) return value[key];
  return [];
}
function assertRequest({ runId, namespace, area, quantity, label }) {
  if (runId === 'RUN-17') {
    requireThat(/^TEST_ONLY:TF-RUN-17-[a-f0-9]{12}RUN17$/i.test(String(namespace || '')) &&
      ['ALMACEN', 'EXTRUSION'].includes(area) && Number.isSafeInteger(quantity) && quantity > 0 && quantity <= 6 &&
      typeof label === 'string' && /^[A-Za-z0-9 _-]{1,64}$/.test(label),
    'QR_BATCH_CONTRACT_INVALID', 'An exact RUN-17 TEST_ONLY namespace, area, quantity and label are required.');
    return { quantity, area_code: area, nomenclature_prefix: area === 'ALMACEN' ? 'ALM' : 'EXT',
      notes: `[${namespace}] TEST_ONLY ${runId} ${label}` };
  }
  const match = NAMESPACE.exec(String(namespace || ''));
  const run = String(runId || '').match(/^RUN-(01|04|05|06|07|11|12|13)$/)?.[1];
  const suffix = normalized(match?.[3]);
  // The sealed v3 industrial extension predates the TF-RUN namespace format.
  // Keep its exact namespace for the two bound runs and their provenance.
  const legacy = /^TFQA-CERT-EXT-V2-([a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})-RUNS-06-07-COLOR-ISOLATED-V3$/i.test(String(namespace || ''));
  const bound = (legacy && ['06', '07'].includes(run)) || (match && run && ((match[1] === run && suffix === '') ||
    (['06', '07'].includes(run) && match[1] === '06' && suffix === '-RUNS-06-07-COLOR-ISOLATED-V3') ||
    (['12', '13'].includes(run) && match[1] === '06' &&
      suffix === `-RUNS-06-07-COLOR-ISOLATED-V3-RUN-${run}-PREP`)));
  const allowedArea = ['ALMACEN', 'EXTRUSION'].includes(area) || (run === '01' && area === 'TELARES');
  requireThat(bound && allowedArea && Number.isSafeInteger(quantity) && quantity > 0 && quantity <= 6 &&
    typeof label === 'string' && /^[A-Za-z0-9 _-]{1,64}$/.test(label),
  'QR_BATCH_CONTRACT_INVALID', 'An exact run-bound TEST_ONLY namespace, area, quantity and label are required.');
  return { quantity, area_code: area, nomenclature_prefix: { ALMACEN: 'ALM', EXTRUSION: 'EXT', TELARES: 'CON' }[area],
    notes: `[${namespace}] TEST_ONLY ${runId} ${label}` };
}
function assertProcess(user) {
  const role = normalized(user?.role?.code || user?.role);
  const area = normalized(user?.area?.code || user?.role?.area?.code);
  const permissions = Array.isArray(user?.permissions) ? user.permissions.map((p) => normalized(p?.code || p)) : [];
  requireThat(Number(user?.id) > 0 && role === 'SUPERVISOR_EXTRUSION' && area === 'EXTRUSION' && permissions.includes('QR.READ'),
    'QR_BATCH_READER_UNAUTHORIZED', 'The process actor must prove effective QR read access.');
}

// The transport and journal are injected for offline tests. The production
// wrapper below supplies only the guarded browser transport and durable journal.
async function performIndustrialQrBatch({ request, journal, expectedInstanceId, resume, priorReadback, readBatchProof, ...input }) {
  const payload = assertRequest(input);
  requireThat(typeof journal === 'function', 'QR_BATCH_JOURNAL_REQUIRED', 'A durable journal is required before dispatch.');
  async function get(actor, route) {
    const response = await request(actor, 'GET', route);
    requireThat(response.status === 200 && response.body?.success !== false, 'QR_BATCH_READ_FAILED', `Authorized QR readback failed (${route}).`);
    return data(response.body);
  }
  const health = await request('process', 'GET', '/api/health/test-target');
  assertIndustrialTargetResponse(health.status, health.body, expectedInstanceId);
  const [admin, processUser, areas, batches] = await Promise.all([
    get('warehouse', '/api/auth/me'), get('process', '/api/auth/me'), get('process', '/api/areas'),
    get('process', '/api/qr/batches?limit=500'),
  ]);
  if (input.area === 'TELARES' && input.runId === 'RUN-01') {
    const role = normalized(admin?.role?.code || admin?.role);
    requireThat(['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(role),
      'QR_BATCH_ACTOR_UNAUTHORIZED', 'Only the authorized global QA actor may generate RUN-01 TELARES labels.');
    assertIndustrialQrActor(admin, role);
    const listingActor = await get('listing', '/api/auth/me');
    assertWarehouseIndustrialQrActor(listingActor);
    requireThat(Number(listingActor.id) !== Number(admin.id), 'QR_BATCH_ACTORS_NOT_DISTINCT',
      'TELARES batch generation requires a distinct authorized warehouse listing actor.');
  } else assertWarehouseIndustrialQrActor(admin);
  assertProcess(processUser);
  requireThat(Number(admin.id) !== Number(processUser.id), 'QR_BATCH_ACTORS_NOT_DISTINCT', 'Distinct warehouse and process actors are required.');
  const matchingAreas = rows(areas).filter((a) => normalized(a.code) === input.area && a.is_active === true);
  requireThat(matchingAreas.length === 1 && Number(matchingAreas[0].id) > 0, 'QR_BATCH_AREA_INVALID', 'Exactly one active target area is required.');
  requireThat(resume || !rows(batches).some((batch) => String(batch.notes || '') === payload.notes),
    'QR_BATCH_ALREADY_EXISTS', 'A matching TEST_ONLY batch already exists; no duplicate will be created.');
  let batch;
  if (resume) {
    requireThat(typeof readBatchProof === 'function', 'QR_BATCH_RECOVERY_PROOF_REQUIRED', 'Recovery requires an exact read-only batch proof.');
    batch = await readBatchProof({ notes: payload.notes, actorId: Number(admin.id), areaId: Number(matchingAreas[0].id),
      quantity: input.quantity, namespace: input.namespace, requireUnused: true });
    if (priorReadback) requireThat(Number(priorReadback.batchId) === Number(batch?.id),
      'QR_BATCH_RECOVERY_PROOF_INVALID', 'The previously verified batch identity changed.');
  } else {
    await journal({ event: 'QR_BATCH_DISPATCH_ARMED', runId: input.runId, namespace: input.namespace,
      area: input.area, quantity: input.quantity, actorId: Number(admin.id), areaId: Number(matchingAreas[0].id), payload });
    const response = await request('warehouse', 'POST', '/api/qr/batches', payload);
    const result = data(response.body);
    await journal({ event: 'QR_BATCH_RESPONSE', status: response.status || null, batchId: Number(result?.batch?.id) || null });
    requireThat(response.status === 201 && response.body?.success === true,
      'QR_BATCH_OUTCOME_UNCONFIRMED', 'The QR batch outcome is unconfirmed; do not retry or clean up.');
    batch = result?.batch;
  }
  const id = Number(batch?.id);
  requireThat(Number.isSafeInteger(id) && id > 0, 'QR_BATCH_OUTCOME_UNCONFIRMED', 'The response did not identify the created batch; do not retry.');
  requireThat(Number(batch?.id) === id && String(batch?.notes || '') === payload.notes &&
    normalized(batch?.assigned_area?.code) === input.area && Number(batch?.quantity) === input.quantity,
  'QR_BATCH_READBACK_MISMATCH', 'The persisted batch does not match the exact TEST_ONLY request.');
  // Warehouse clerks may list virgin codes for identity requests across areas.
  // The batch-list endpoint requires separate read privileges. Fetch the last
  // bounded page of this authorized list and fail closed if concurrent changes
  // prevent the newly created batch from being identified exactly.
  const listingActor = input.area === 'TELARES' ? 'listing' : 'warehouse';
  const firstPage = await get(listingActor, '/api/qr/identity-requests/available-codes?limit=500&offset=0');
  requireThat(Number.isSafeInteger(Number(firstPage?.total)) && Number(firstPage.total) >= 0,
    'QR_BATCH_READBACK_MISMATCH', 'The warehouse code listing did not return a valid count.');
  const page = Number(firstPage.total) > 500
    ? await get(listingActor, `/api/qr/identity-requests/available-codes?limit=500&offset=${Number(firstPage.total) - 500}`) : firstPage;
  const tokens = rows(page).filter((token) => Number(token.batch_id) === id);
  requireThat(tokens.length === input.quantity, 'QR_BATCH_READBACK_MISMATCH', 'The persisted batch count differs.');
  const verified = [];
  for (const token of tokens) {
    const code = String(token.qr_code || '').trim();
    requireThat(code && Number(token.batch_assigned_area_id) === Number(matchingAreas[0].id) &&
      normalized(token.status) === 'UNASSIGNED' && !verified.some((r) => normalized(r.code) === normalized(code)),
    'QR_BATCH_READBACK_MISMATCH', 'A QR identity is missing, duplicated, or not assigned to the target batch area.');
    // This endpoint selects only active UNASSIGNED codes. Full traceability
    // lookup has additional area-routing restrictions for virgin labels.
    verified.push(Object.freeze({ id: Number(token.id), code, availableCode: token }));
  }
  const codes = verified.map((v) => v.code);
  if (priorReadback) {
    requireThat(Array.isArray(priorReadback.codes) && priorReadback.codes.length === codes.length &&
      [...priorReadback.codes].sort().join('\n') === [...codes].sort().join('\n'),
    'QR_BATCH_RECOVERY_PROOF_INVALID', 'The previously verified QR identities changed.');
  } else {
    await journal({ event: 'QR_BATCH_READBACK_VERIFIED', runId: input.runId, batchId: id, codes });
  }
  return Object.freeze({ batch, tokens: Object.freeze(verified) });
}

function applicationTransport(pages) {
  let posted = false;
  return async (actor, method, route, payload) => {
    const page = pages[actor];
    requireThat(page && new URL(page.url()).origin === UI, 'QR_BATCH_ORIGIN_INVALID', 'The authenticated application page must be local industrial QA.');
    requireThat((method === 'GET' && payload === undefined && route.startsWith('/api/')) ||
      (actor === 'warehouse' && method === 'POST' && route === '/api/qr/batches' && payload),
    'QR_BATCH_HTTP_SCOPE_INVALID', 'Only the scoped QR batch request is permitted.');
    if (method === 'POST') {
      requireThat(!posted, 'QR_BATCH_ALREADY_DISPATCHED', 'This QR client already dispatched its only POST.');
      posted = true;
    }
    return page.evaluate(async ({ api, method: m, route: r, payload: p }) => {
      const { default: client } = await import('/src/api/axiosClient.js');
      try {
        const response = await client.request({ method: m, url: new URL(r, api).toString(), timeout: 15000, ...(p ? { data: p } : {}) });
        return { status: response.status, body: response.data };
      } catch (error) { return { status: error?.response?.status || null, body: null }; }
    }, { api: API, method, route, payload });
  };
}

async function readExactBatchProof({ notes, actorId, areaId, quantity, namespace, requireUnused = false, requireAbsent = false, expectedNamespaceBatchCount }) {
  const env = readIndustrialQaEnv();
  const config = industrialAdmin.connectionConfig(env);
  requireThat(config.database === TARGET_IDENTITY.database && config.host === TARGET_IDENTITY.host &&
    Number(config.port) === TARGET_IDENTITY.port && config.user === TARGET_IDENTITY.owner && config.ssl === false,
  'QR_BATCH_RECOVERY_TARGET_INVALID', 'Recovery is restricted to the authorized industrial QA target.');
  const client = await industrialAdmin.openTargetConnection(env);
  let inTransaction = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    inTransaction = true;
    const identity = (await client.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
    requireThat(identity?.database === TARGET_IDENTITY.database && identity.role === TARGET_IDENTITY.owner &&
      identity.host === TARGET_IDENTITY.host && Number(identity.port) === TARGET_IDENTITY.port &&
      identity.owner === TARGET_IDENTITY.owner && identity.marker === TARGET_IDENTITY.marker &&
      identity.instance_id === env.DB_TEST_INSTANCE_ID, 'QR_BATCH_RECOVERY_TARGET_INVALID', 'Read-only recovery identity did not match.');
    const matches = (await client.query(`SELECT b.id, b.batch_code, b.quantity, b.notes, b.created_by,
      a.id AS area_id, a.code AS area_code, a.is_active AS area_active
      FROM public.qr_batches b JOIN public.areas a ON a.id=b.assigned_area_id
      WHERE b.notes=$1 ORDER BY b.id`, [notes])).rows;
    if (expectedNamespaceBatchCount !== undefined) {
      const count = (await client.query(`SELECT count(*) AS count FROM public.qr_batches WHERE strpos(coalesce(notes,''),$1)>0`, [namespace])).rows[0];
      requireThat(Number.isSafeInteger(expectedNamespaceBatchCount) && Number(count?.count) === expectedNamespaceBatchCount,
        'QR_BATCH_RECOVERY_PROOF_INVALID', 'The exact namespace batch count changed.');
    }
    if (requireAbsent) {
      requireThat(typeof namespace === 'string' && namespace.includes('RUNS-06-07-COLOR-ISOLATED-V3') && matches.length === 0,
        'QR_BATCH_RECOVERY_PROOF_INVALID', 'An existing exact batch prevents pre-dispatch recovery.');
      const count = (await client.query(`SELECT count(*) AS count FROM public.qr_batches WHERE strpos(coalesce(notes,''),$1)>0`, [namespace])).rows[0];
      requireThat(Number(count?.count) === 0, 'QR_BATCH_RECOVERY_PROOF_INVALID', 'A batch already uses this namespace; recovery is refused.');
      await client.query('COMMIT');
      inTransaction = false;
      return Object.freeze({ absent: true, namespace, instanceId: identity.instance_id });
    }
    requireThat(matches.length === 1 && Number(matches[0].created_by) === actorId &&
      Number(matches[0].area_id) === areaId && matches[0].area_active === true && Number(matches[0].quantity) === quantity,
    'QR_BATCH_RECOVERY_PROOF_INVALID', 'Exactly one owned batch must match the journaled notes, area and quantity.');
    const codes = (await client.query(`SELECT q.id, q.qr_code, q.batch_id, q.status, q.is_active,
      a.id AS area_id, a.code AS area_code, a.is_active AS area_active
      FROM public.qr_codes q LEFT JOIN public.areas a ON a.id=q.assigned_area_id
      WHERE q.batch_id=$1 ORDER BY q.id`, [Number(matches[0].id)])).rows;
    requireThat(codes.length === quantity && new Set(codes.map((q) => Number(q.id))).size === quantity,
      'QR_BATCH_RECOVERY_PROOF_INVALID', 'The exact batch must contain the expected distinct QR identities.');
    if (requireUnused) {
      requireThat(typeof namespace === 'string' && (namespace.startsWith('TEST_ONLY:TF-RUN-') ||
        /^TFQA-CERT-EXT-V2-[a-f0-9-]{36}-RUNS-06-07-COLOR-ISOLATED-V3$/i.test(namespace)) &&
        codes.every((q) => q.is_active === true && q.status === 'UNASSIGNED' && Number(q.area_id) === areaId),
      'QR_BATCH_RECOVERY_PROOF_INVALID', 'Only unused active QR identities in the target area can be recovered.');
      const usage = (await client.query(`SELECT
        (SELECT count(*) FROM public.lotes WHERE qr_id=ANY($1::integer[])) AS lots,
        (SELECT count(*) FROM public.traceable_items WHERE qr_code_id=ANY($1::integer[])) AS traceables,
        (SELECT count(*) FROM public.consumption_orders WHERE strpos(coalesce(notes,''),$2)>0) AS orders`,
      [codes.map((q) => Number(q.id)), namespace])).rows[0];
      requireThat(usage && ['lots', 'traceables', 'orders'].every((key) => Number(usage[key]) === 0),
        'QR_BATCH_RECOVERY_PROOF_INVALID', 'Existing lot, traceable or order usage prevents QR recovery.');
    }
    await client.query('COMMIT');
    inTransaction = false;
    const row = matches[0];
    return { id: Number(row.id), batch_code: row.batch_code, quantity: Number(row.quantity), notes: row.notes,
      assigned_area: { id: Number(row.area_id), code: row.area_code, is_active: row.area_active },
      codes: codes.map((q) => ({ id: Number(q.id), qr_code: q.qr_code, batch_id: Number(q.batch_id),
        status: q.status, is_active: q.is_active,
        assigned_area: { id: Number(q.area_id), code: q.area_code, is_active: q.area_active } })) };
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end().catch(() => {}); }
}

function validateQrJournal(events, input) {
  const [armed, response, readback] = events;
  const payload = assertRequest(input);
  requireThat([2, 3].includes(events.length) && armed?.event === 'QR_BATCH_DISPATCH_ARMED' && armed.runId === input.runId &&
    armed.namespace === input.namespace && armed.area === input.area && Number(armed.quantity) === input.quantity &&
    JSON.stringify(armed.payload) === JSON.stringify(payload) && response?.event === 'QR_BATCH_RESPONSE' && response.status === 201 &&
    (!readback || (readback.event === 'QR_BATCH_READBACK_VERIFIED' && readback.runId === input.runId &&
      Number.isSafeInteger(Number(readback.batchId)) && Number(readback.batchId) > 0 &&
      (!response.batchId || Number(response.batchId) === Number(readback.batchId)) && Array.isArray(readback.codes) &&
      readback.codes.length === input.quantity && new Set(readback.codes).size === input.quantity)),
  'QR_BATCH_JOURNAL_EXISTS', 'An existing QR journal does not prove a single successful dispatch eligible for read-only recovery.');
  return readback || null;
}

async function protectedJournal(input) {
  assertAuthorizedLocalAppData(process.env.LOCALAPPDATA);
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const key = crypto.createHash('sha256').update(`${input.runId}\n${input.namespace}\n${input.label}`).digest('hex').slice(0, 24);
  let file = path.join(root, `${input.runId.toLowerCase()}-qr-api.${key}.journal.jsonl`);
  let created = false;
  let resume = false;
  let priorReadback = null;
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    requireThat(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === root,
      'QR_BATCH_JOURNAL_INVALID', 'The protected QR journal path changed.');
    let events = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    if (process.env.TRACEFLOW_RUN07_RESUME_VERIFIED_BATCHES === '1' && input.runId === 'RUN-07' && input.label === 'material inputs' &&
        fs.existsSync(`${file}.recovery-1`)) {
      const linked = `${file}.recovery-1`;
      const stat = fs.lstatSync(linked);
      requireThat(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(linked)) === root,
        'QR_BATCH_JOURNAL_INVALID', 'The linked QR recovery journal changed.');
      const linkedEvents = fs.readFileSync(linked, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
      const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      requireThat(events.length === 1 && linkedEvents[0]?.event === 'QR_BATCH_PRE_DISPATCH_RECOVERY_VERIFIED' && linkedEvents[0].previousHash === hash,
        'QR_BATCH_JOURNAL_EXISTS', 'The QR recovery journal is not linked to its original.');
      events = linkedEvents.slice(1);
    }
    if (input.runId === 'RUN-07' && input.label === 'material inputs' && process.env.TRACEFLOW_RUN07_RECOVER_PRE_DISPATCH === '1' && events.length === 1) {
      const armed = events[0];
      const payload = assertRequest(input);
      requireThat(armed.event === 'QR_BATCH_DISPATCH_ARMED' && armed.runId === input.runId && armed.namespace === input.namespace &&
        armed.area === input.area && Number(armed.quantity) === input.quantity && JSON.stringify(armed.payload) === JSON.stringify(payload),
      'QR_BATCH_JOURNAL_EXISTS', 'The existing QR journal does not prove the exact armed RUN-07 request.');
      const proof = await readExactBatchProof({ notes: payload.notes, namespace: input.namespace, requireAbsent: true });
      const previousHash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      file = `${file}.recovery-1`;
      requireThat(!fs.existsSync(file), 'QR_BATCH_JOURNAL_EXISTS', 'A linked QR recovery attempt already exists.');
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, `${JSON.stringify({ event: 'QR_BATCH_PRE_DISPATCH_RECOVERY_VERIFIED', previousHash, proof })}\n`); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      created = true;
    } else {
      priorReadback = validateQrJournal(events, input);
      created = true;
      resume = true;
    }
  }
  const append = (event) => {
    const bytes = Buffer.from(`${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
    if (!created) {
      let fd;
      try { fd = fs.openSync(file, 'wx', 0o600); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
      catch (error) { if (error.code === 'EEXIST') fail('QR_BATCH_JOURNAL_EXISTS', 'A prior dispatch journal prevents repetition.'); throw error; }
      finally { if (fd !== undefined) fs.closeSync(fd); }
      created = true;
      return;
    }
    const stat = fs.lstatSync(file);
    requireThat(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === root,
      'QR_BATCH_JOURNAL_INVALID', 'The protected QR journal path changed.');
    const fd = fs.openSync(file, 'a');
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  return { append, resume, priorReadback };
}

async function createIndustrialQrBatch({ warehousePage, processPage, qrListingPage, journal, ...input }) {
  assertRequest(input);
  requireThat(warehousePage && processPage && typeof journal === 'function', 'QR_BATCH_CONTRACT_INVALID', 'Authenticated pages and a journal are required.');
  requireThat(input.area !== 'TELARES' || qrListingPage, 'QR_BATCH_CONTRACT_INVALID',
    'RUN-01 TELARES requires a separate authenticated warehouse listing page.');
  const usedKeys = used.get(warehousePage) || new Set();
  const key = `${input.namespace}\n${input.label}`;
  requireThat(!usedKeys.has(key), 'QR_BATCH_ALREADY_DISPATCHED', 'A repeated QR batch request is refused.');
  usedKeys.add(key); used.set(warehousePage, usedKeys);
  const durable = await protectedJournal(input);
  return performIndustrialQrBatch({ ...input, expectedInstanceId: readIndustrialExpectedInstanceId(),
    request: applicationTransport({ warehouse: warehousePage, process: processPage, listing: qrListingPage }),
    resume: durable.resume, priorReadback: durable.priorReadback, readBatchProof: readExactBatchProof,
    journal: async (event) => { durable.append(event); await journal(event); } });
}

module.exports = { createIndustrialQrBatch, performIndustrialQrBatch, assertRequest, readExactBatchProof, validateQrJournal };
