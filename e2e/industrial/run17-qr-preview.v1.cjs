'use strict';

// A thermal preview reserves a payload in the backend audit trail. It never
// requests a physical print. Keep the payload in the protected local store only.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertAuthorizedLocalAppData } = require('./run07-production-change.provisioner.v3.cjs');
const { assertWarehouseIndustrialQrActor, assertIndustrialQrActor } = require('./industrial-qr-actor.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const UI = 'http://127.0.0.1:5174';
const API = 'http://127.0.0.1:4001';
const used = new WeakMap();
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function requireThat(value, code, message) { if (!value) fail(code, message); }
function data(body) {
  let value = body;
  for (let i = 0; i < 4 && value && !Array.isArray(value) && value.data !== undefined; i++) value = value.data;
  return value;
}
function contract({ runId, namespace, batch, token }) {
  const code = String(token?.code || '');
  const match = /^TEST_ONLY:TF-RUN-(\d{2})-[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}((?:-[A-Z0-9]+)*)$/i.exec(namespace || '');
  const run = /^RUN-(01|04|05|06|07|11|12|13)$/.exec(runId || '')?.[1];
  const suffix = String(match?.[2] || '').toUpperCase();
  const legacy = /^TFQA-CERT-EXT-V2-[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-RUNS-06-07-COLOR-ISOLATED-V3$/i.test(namespace || '');
  const run17 = runId === 'RUN-17' && /^TEST_ONLY:TF-RUN-17-[a-f0-9]{12}RUN17$/i.test(namespace || '');
  const bound = run17 || (legacy && ['06', '07'].includes(run)) || (match && run && ((match[1] === run && suffix === '') ||
    (['06', '07'].includes(run) && match[1] === '06' && suffix === '-RUNS-06-07-COLOR-ISOLATED-V3') ||
    (['12', '13'].includes(run) && match[1] === '06' && suffix === `-RUNS-06-07-COLOR-ISOLATED-V3-RUN-${run}-PREP`)));
  requireThat(bound &&
    Number.isSafeInteger(Number(batch?.id)) && Number(batch.id) > 0 &&
    Number.isSafeInteger(Number(token?.id)) && Number(token.id) > 0 &&
    /^(ALM|EXT|CON)-\d{9}$/.test(code) && String(batch?.notes || '').includes(namespace) &&
    String(batch.notes).includes('TEST_ONLY') && Number(batch?.assigned_area?.id) > 0 &&
    (['ALMACEN', 'EXTRUSION'].includes(batch?.assigned_area?.code) || (run === '01' && batch?.assigned_area?.code === 'TELARES')) &&
    code.startsWith(`${({ ALMACEN: 'ALM', EXTRUSION: 'EXT', TELARES: 'CON' })[batch?.assigned_area?.code]}-`),
  'QR_PREVIEW_CONTRACT_INVALID', 'An exact run-scoped TEST_ONLY batch and QR identity are required.');
  return { runId, namespace, batchId: Number(batch.id), qrId: Number(token.id), code, area: batch.assigned_area.code };
}

async function performIndustrialQrPreview({ request, journal, expectedInstanceId, cached, savePayload, ...input }) {
  const scope = contract(input);
  requireThat(typeof journal === 'function', 'QR_PREVIEW_JOURNAL_REQUIRED', 'A durable preview journal is required.');
  const health = await request('GET', '/api/health/test-target');
  assertIndustrialTargetResponse(health.status, health.body, expectedInstanceId);
  const me = await request('GET', '/api/auth/me');
  requireThat(me.status === 200, 'QR_PREVIEW_ACTOR_INVALID', 'The QR preview actor is not authenticated.');
  const actor = data(me.body);
  const role = String(actor?.role?.code || actor?.role || '').toUpperCase();
  const warehouse = ['ADMIN_ALM', 'ADMIN_ALMACEN'].includes(role);
  if (warehouse) {
    assertWarehouseIndustrialQrActor(actor);
    requireThat(scope.area === 'ALMACEN', 'QR_PREVIEW_AREA_FORBIDDEN', 'Warehouse preview is restricted to its own area.');
  } else {
    requireThat(['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(role),
      'QR_PREVIEW_ACTOR_INVALID', 'An authorized QR batch manager is required.');
    assertIndustrialQrActor(actor, role);
  }
  let qr;
  if (warehouse) {
    const first = await request('GET', '/api/qr/identity-requests/available-codes?limit=500&offset=0');
    requireThat(first.status === 200, 'QR_PREVIEW_READ_FAILED', 'Authorized warehouse QR listing failed.');
    const listing = data(first.body);
    requireThat(Number.isSafeInteger(Number(listing?.total)) && Number(listing.total) >= 0,
      'QR_PREVIEW_READ_FAILED', 'Warehouse QR listing count is invalid.');
    const page = Number(listing.total) > 500
      ? await request('GET', `/api/qr/identity-requests/available-codes?limit=500&offset=${Number(listing.total) - 500}`) : first;
    requireThat(page.status === 200, 'QR_PREVIEW_READ_FAILED', 'Authorized warehouse QR listing failed.');
    const matches = (data(page.body)?.items || []).filter((r) => Number(r.id) === scope.qrId &&
      Number(r.batch_id) === scope.batchId && r.qr_code === scope.code && r.status === 'UNASSIGNED' &&
      Number(r.batch_assigned_area_id) === Number(input.batch.assigned_area.id));
    requireThat(matches.length === 1, 'QR_PREVIEW_IDENTITY_MISMATCH', 'The exact active virgin QR was not found.');
    qr = matches[0];
  } else {
    const response = await request('GET', `/api/qr/codes?search=${encodeURIComponent(scope.code)}&limit=500`);
    const matches = response.status === 200 ? (data(response.body)?.items || []).filter((r) =>
      Number(r.id) === scope.qrId && Number(r.batch_id) === scope.batchId && r.qr_code === scope.code &&
      r.is_active === true && r.status === 'UNASSIGNED' && r.assigned_area?.code === scope.area) : [];
    requireThat(matches.length === 1, 'QR_PREVIEW_IDENTITY_MISMATCH', 'The exact active virgin QR was not found.');
    qr = matches[0];
  }
  if (cached) {
    const encoded = String(cached.encoded || '');
    requireThat(cached.runId === scope.runId && cached.namespace === scope.namespace &&
      Number(cached.batchId) === scope.batchId && Number(cached.qrId) === scope.qrId && cached.code === scope.code &&
      encoded.startsWith('AGY:') && encoded.length > 20 &&
      crypto.createHash('sha256').update(encoded).digest('hex') === cached.payloadSha256,
    'QR_PREVIEW_CACHE_INVALID', 'The protected preview does not match the verified exact QR.');
    return encoded;
  }
  await journal({ event: 'QR_PREVIEW_DISPATCH_ARMED', runId: scope.runId, batchId: scope.batchId, qrId: scope.qrId });
  const response = await request('POST', `/api/qr/${encodeURIComponent(qr.qr_code)}/print-preview`, { label_size: '62x55' });
  const result = data(response.body);
  const encoded = String(result?.preview?.encoded_payload || '');
  requireThat(response.status === 200 && response.body?.success === true && Number(result?.summary?.quantity) === 1 &&
    result?.preview?.qr_code === scope.code && encoded.startsWith('AGY:') && encoded.length > 20,
  'QR_PREVIEW_OUTCOME_UNCONFIRMED', 'The preview outcome is unconfirmed; do not retry or print.');
  const payloadSha256 = crypto.createHash('sha256').update(encoded).digest('hex');
  if (savePayload) await savePayload({ ...scope, encoded, payloadSha256 });
  await journal({ event: 'QR_PREVIEW_VERIFIED', runId: scope.runId, batchId: scope.batchId, qrId: scope.qrId, payloadSha256 });
  return encoded;
}

function transport(page) {
  return async (method, route, payload) => {
    requireThat(page && new URL(page.url()).origin === UI &&
      ((method === 'GET' && route.startsWith('/api/') && payload === undefined) ||
       (method === 'POST' && /^\/api\/qr\/(ALM|EXT|CON)-\d{9}\/print-preview$/.test(route) && payload?.label_size === '62x55')),
    'QR_PREVIEW_SCOPE_INVALID', 'Only the scoped local application preview is allowed.');
    return page.evaluate(async ({ api, method: m, route: r, payload: p }) => {
      const { default: client } = await import('/src/api/axiosClient.js');
      try {
        const response = await client.request({ method: m, url: new URL(r, api).toString(), timeout: 15000, ...(p ? { data: p } : {}) });
        return { status: response.status, body: response.data };
      } catch (error) { return { status: error?.response?.status || null, body: null }; }
    }, { api: API, method, route, payload });
  };
}

async function previewIndustrialQr({ page, ...input }) {
  const scope = contract(input);
  const keys = used.get(page) || new Set();
  const key = `${scope.runId}:${scope.batchId}:${scope.qrId}`;
  requireThat(!keys.has(key), 'QR_PREVIEW_ALREADY_ATTEMPTED', 'This preview was already attempted by the client.');
  keys.add(key); used.set(page, keys);
  assertAuthorizedLocalAppData(process.env.LOCALAPPDATA);
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const name = crypto.createHash('sha256').update(key + '\n' + scope.namespace).digest('hex').slice(0, 24);
  const file = path.join(root, `qr-preview.${name}.journal.jsonl`);
  const payloadFile = path.join(root, `qr-preview.${name}.payload.json`);
  function protectedRead(target) {
    const stat = fs.lstatSync(target);
    requireThat(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(target)) === root,
      'QR_PREVIEW_CACHE_INVALID', 'The protected preview artifact path changed.');
    return fs.readFileSync(target, 'utf8');
  }
  let cached;
  if (fs.existsSync(file) || fs.existsSync(payloadFile)) {
    const events = protectedRead(file).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    requireThat(events.length === 2 && events[0].event === 'QR_PREVIEW_DISPATCH_ARMED' &&
      events[1].event === 'QR_PREVIEW_VERIFIED' && events.every((event) => event.runId === scope.runId &&
        Number(event.batchId) === scope.batchId && Number(event.qrId) === scope.qrId),
    'QR_PREVIEW_ALREADY_ATTEMPTED', 'An incomplete preview journal prevents another POST.');
    cached = JSON.parse(protectedRead(payloadFile));
    requireThat(cached.payloadSha256 === events[1].payloadSha256,
      'QR_PREVIEW_CACHE_INVALID', 'The protected preview hash differs from its journal.');
  }
  let created = false;
  const journal = (event) => {
    const bytes = Buffer.from(`${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
    if (!created) {
      let fd;
      try { fd = fs.openSync(file, 'wx', 0o600); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
      catch (error) { if (error.code === 'EEXIST') fail('QR_PREVIEW_ALREADY_ATTEMPTED', 'An existing preview journal prevents repetition.'); throw error; }
      finally { if (fd !== undefined) fs.closeSync(fd); }
      created = true;
    } else {
      const stat = fs.lstatSync(file);
      requireThat(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === root,
        'QR_PREVIEW_JOURNAL_INVALID', 'The protected preview journal path changed.');
      const fd = fs.openSync(file, 'a');
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  };
  const savePayload = (payload) => {
    const bytes = Buffer.from(`${JSON.stringify(payload)}\n`);
    const fd = fs.openSync(payloadFile, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    requireThat(protectedRead(payloadFile) === bytes.toString('utf8'), 'QR_PREVIEW_CACHE_INVALID', 'Protected preview readback failed.');
  };
  return performIndustrialQrPreview({ ...input, expectedInstanceId: readIndustrialExpectedInstanceId(), request: transport(page),
    journal, cached, savePayload });
}

module.exports = { previewIndustrialQr, performIndustrialQrPreview, contract };
