'use strict';

// Additive, fail-closed RUN-17 lane. The current Telares UI correctly blocks
// the incompatible rack before it can reach the backend. This lane keeps that
// UI guard intact and sends one exact negative request through the application's
// own authenticated Axios client in the already-open browser context.
// It never reads/extracts an auth token, writes fixtures, retries, or cleans up.

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  FORMAT,
  VERSION,
} = require('../../backend/src/scripts/qa-industrial-admin/industrial-scenario-fixtures.v1.cjs');
const {
  buildOperationRequest,
  discoverFixtureBinding,
  assertAllowedActionIfExposed,
} = require('./industrial-scenario-api-executors.v1.cjs');
const {
  assertIndustrialTargetResponse,
  readIndustrialExpectedInstanceId,
} = require('./industrial-target-preflight.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');

const UI_ORIGIN = 'http://127.0.0.1:5174';
const API_ORIGIN = 'http://127.0.0.1:4001';
const RUN17_PATH = /^\/api\/telares\/looms\/[1-9][0-9]*\/load-creel$/;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ACTIVE_INPUT_QR_STATUSES = new Set(['ASSIGNED']);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function apiData(body) {
  let value = body;
  for (let depth = 0; depth < 4 && value && !Array.isArray(value) && value.data !== undefined; depth += 1) value = value.data;
  return value;
}

function apiItems(body) {
  const value = apiData(body);
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'data', 'racks', 'looms', 'boms']) {
    if (Array.isArray(value?.[key])) return value[key];
  }
  return [];
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function requireTestOnlyBinding(binding, plan) {
  if (!binding || binding.testOnly !== true || binding.testOnlyMarker !== 'TEST_ONLY' ||
      binding.fixtureId !== plan.fixtureId || binding.fixtureNamespace !== plan.namespace ||
      binding.persisted !== true || binding.readSource !== 'APPLICATION_READBACK') {
    fail('FIXTURE_BINDING_UNVERIFIED', 'RUN-17 needs an exact persisted TEST_ONLY binding from application readback.');
  }
}

function verifyOperator(authBody) {
  const user = apiData(authBody);
  const role = String(user?.role?.code || user?.role_code || user?.role || '').toUpperCase();
  const permissions = Array.isArray(user?.permissions) ? user.permissions.map((p) => String(p?.code || p).toLowerCase()) : [];
  if (role !== 'OPERADOR_TELARES' || !Number.isInteger(Number(user?.id)) || Number(user.id) <= 0 ||
      user.is_active === false || !permissions.includes('qr.read')) fail('ACTOR_ROLE_NOT_AUTHORIZED', 'The current authenticated operator must prove effective QR read access.');
  return Object.freeze({ userId: Number(user.id), role });
}

function createApplicationSessionClient(page) {
  if (!page || typeof page.evaluate !== 'function' || typeof page.url !== 'function' || new URL(page.url()).origin !== UI_ORIGIN) {
    fail('UI_ORIGIN_REJECTED', `RUN-17 requires the authenticated application page at ${UI_ORIGIN}.`);
  }

  let postUsed = false;
  async function request(method, path, payload) {
    if (!String(path || '').startsWith('/api/')) fail('HTTP_SCOPE_REJECTED', 'RUN-17 application requests must use an explicit /api/ path.');
    if (method === 'GET' && payload !== undefined) fail('HTTP_SCOPE_REJECTED', 'RUN-17 readbacks do not accept request payloads.');
    if (method === 'POST' && (!RUN17_PATH.test(path) || !payload || typeof payload !== 'object')) {
      fail('HTTP_SCOPE_REJECTED', 'RUN-17 permits one POST only to the exact load-creel endpoint.');
    }
    if (method !== 'GET' && method !== 'POST') fail('HTTP_SCOPE_REJECTED', 'RUN-17 application client permits GET readbacks and one exact negative POST.');
    if (method === 'POST') {
      if (postUsed) fail('RUN17_POST_LATCHED', 'This RUN-17 application client has already used its single POST allowance.');
      postUsed = true;
    }

    try {
      return await page.evaluate(async ({ apiOrigin, method: requestMethod, path: requestPath, payload: requestPayload }) => {
        // Load the same Axios module used by the UI. Its request interceptor
        // supplies the current session normally; this code never reads token
        // storage or constructs authentication headers.
        const { default: axiosClient } = await import('/src/api/axiosClient.js');
        try {
          const response = await axiosClient.request({
            method: requestMethod,
            url: new URL(requestPath, apiOrigin).toString(),
            ...(requestPayload === undefined ? {} : { data: requestPayload }),
          });
          return { status: Number(response.status), body: response.data ?? null, transportError: null };
        } catch (error) {
          if (error?.response) {
            return { status: Number(error.response.status), body: error.response.data ?? null, transportError: null };
          }
          return { status: null, body: null, transportError: String(error?.code || 'APPLICATION_REQUEST_FAILED') };
        }
      }, { apiOrigin: API_ORIGIN, method, path, payload });
    } catch (error) {
      return { status: null, body: null, transportError: String(error?.code || 'BROWSER_APPLICATION_REQUEST_FAILED') };
    }
  }

  return Object.freeze({
    get(path) { return request('GET', path); },
    postOnce(path, payload) { return request('POST', path, payload); },
  });
}

async function readQrTrace(api, qrCode) {
  const [response, traceResponse] = await Promise.all([
    api.get(`/api/qr/codes?search=${encodeURIComponent(qrCode)}&limit=500`),
    api.get(`/api/traceability/scan/${encodeURIComponent(qrCode)}`),
  ]);
  if (response.status !== 200 || traceResponse.status !== 200) fail('READ_API_FAILED', 'RUN-17 authorized QR and trace readback failed.');
  const matches = apiItems(response.body).filter((row) => row.qr_code === qrCode);
  const qr = matches[0];
  const lookup = traceResponse.body?.message;
  if (matches.length !== 1 || !Number.isInteger(Number(qr?.id)) || Number(qr.id) <= 0 ||
      qr.is_active !== true || String(qr.assigned_area?.code || '').toUpperCase() !== 'TELARES' ||
      Number(lookup?.qr?.id) !== Number(qr.id) || lookup.qr.code !== qrCode ||
      Number(lookup.qr.batch_id) !== Number(qr.batch_id)) {
    fail('QR_READBACK_INCOMPLETE', 'RUN-17 QR and trace readbacks must identify the same active rack label.');
  }
  return Object.freeze({
    qr,
    lookup,
    trace: lookup?.traceability_events || null,
  });
}

async function readRun17(api, binding, plan) {
  const [racksResponse, loomsResponse, bomsResponse, wipResponse, scannedPtiResponse, compatiblePtiResponse, qrReadback] = await Promise.all([
    api.get('/api/telares/pti-racks'),
    api.get('/api/telares/looms'),
    api.get('/api/telares/boms'),
    api.get('/api/telares/wip-summary'),
    api.get(`/api/extrusion/pti-products?is_active=true&search=${encodeURIComponent(plan.fixtureValues.scannedPti.code)}`),
    api.get(`/api/extrusion/pti-products?is_active=true&search=${encodeURIComponent(plan.fixtureValues.compatiblePti.code)}`),
    readQrTrace(api, binding.rackQrCode),
  ]);
  for (const response of [racksResponse, loomsResponse, bomsResponse, wipResponse, scannedPtiResponse, compatiblePtiResponse]) {
    if (response.status !== 200) fail('READ_API_FAILED', 'RUN-17 Telares application snapshot readback failed.');
  }
  const rack = apiItems(racksResponse.body).find((row) => Number(row.id) === Number(binding.rackId));
  const loom = apiItems(loomsResponse.body).find((row) => Number(row.id) === Number(binding.loomId));
  const bom = apiItems(bomsResponse.body).find((row) => Number(row.id) === Number(binding.bomId));
  if (!rack || !loom || !bom) fail('FIXTURE_NOT_FOUND', 'RUN-17 rack, loom or BOM is absent from application readback.');
  return Object.freeze({
    rack,
    loom,
    bom,
    wip: apiData(wipResponse.body),
    ptiProducts: [...apiItems(scannedPtiResponse.body), ...apiItems(compatiblePtiResponse.body)],
    qr: qrReadback.qr,
    qrLookup: qrReadback.lookup,
    trace: qrReadback.trace,
  });
}

function assertRun17Before(snapshot, plan) {
  const fixture = plan.fixtureValues;
  const scannedPti = snapshot.ptiProducts.filter((row) => row.code === fixture.scannedPti.code);
  const compatiblePti = snapshot.ptiProducts.filter((row) => row.code === fixture.compatiblePti.code);
  const controlBomItems = (snapshot.bom.items || []).filter((item) =>
    Number(item.pti_product_id || item.ptiProduct?.id) === Number(compatiblePti[0]?.id) &&
    item.ptiProduct?.code === fixture.compatiblePti.code);
  const scannedBomItems = (snapshot.bom.items || []).filter((item) =>
    Number(item.pti_product_id || item.ptiProduct?.id) === Number(scannedPti[0]?.id) ||
    item.ptiProduct?.code === fixture.scannedPti.code);
  const ptiId = Number(snapshot.rack.current_pti_product_id);
  const supportedPtis = Array.isArray(snapshot.loom.supported_pti_types) ? snapshot.loom.supported_pti_types.map(Number) : [];
  const supportedBoms = Array.isArray(snapshot.loom.supported_bom_ids) ? snapshot.loom.supported_bom_ids.map(Number) : [];
  const activeRunBomId = Number(snapshot.loom.active_run?.bom_id ?? snapshot.loom.activeRun?.bom_id ?? 0);
  if (snapshot.rack.rack_code !== fixture.access.rackRef ||
      snapshot.rack.qr_code !== fixture.inputQr.qrRef ||
      snapshot.rack.currentPtiProduct?.code !== fixture.scannedPti.code ||
      Number(snapshot.rack.currentPtiProduct?.id) !== Number(scannedPti[0]?.id) ||
      scannedPti.length !== 1 || scannedPti[0]?.is_active !== true ||
      compatiblePti.length !== 1 || compatiblePti[0]?.is_active !== true ||
      scannedPti[0]?.code === compatiblePti[0]?.code ||
      Number(snapshot.rack.current_pti_product_id) !== Number(scannedPti[0]?.id) ||
      String(snapshot.rack.status || '').toUpperCase() !== 'DISPONIBLE' || Number(snapshot.rack.current_quantity) < 1 ||
      snapshot.rack.destination_route !== 'TELARES_ROLLO' ||
      snapshot.loom.is_active !== true ||
      (supportedPtis.length > 0 && !supportedPtis.includes(ptiId)) ||
      (supportedBoms.length > 0 && !supportedBoms.includes(Number(snapshot.bom.id))) ||
      (activeRunBomId > 0 && activeRunBomId !== Number(snapshot.bom.id)) ||
      snapshot.bom.code !== fixture.bom.code ||
      snapshot.bom.is_active !== true || snapshot.bom.is_provisional === true ||
      Number(snapshot.bom.subarea_id || 0) !== Number(snapshot.loom.subarea_id || 0) ||
      Number(snapshot.rack.destination_subarea_id || 0) !== Number(snapshot.loom.subarea_id || 0) ||
      scannedBomItems.length !== 0 || controlBomItems.length !== 1 ||
      snapshot.qr?.qr_code !== fixture.inputQr.qrRef ||
      snapshot.qr?.is_active !== true ||
      !ACTIVE_INPUT_QR_STATUSES.has(String(snapshot.qr?.status || '').toUpperCase()) ||
      !String(snapshot.qr?.qr_code || '').startsWith(`TEST_ONLY-${plan.fixtureId}-`) ||
      String(snapshot.qr?.qr_code || '').toUpperCase() !== String(fixture.inputQr.qrRef).toUpperCase() ||
      !Array.isArray(snapshot.trace) || snapshot.trace.length === 0) {
    fail('RUN17_PRECONDITION_MISMATCH', 'RUN-17 active TEST_ONLY rack/BOM/PTI compatibility readback does not match the versioned fixture.');
  }
}

function buildRun17OperationRequest(plan, binding) {
  const request = buildOperationRequest('RUN-17', plan, binding);
  if (request.method !== 'POST' || request.expectedStatus !== 409 || request.expectedErrorCode !== 'PTI_NOT_IN_SELECTED_BOM' ||
      !RUN17_PATH.test(request.path) || request.payload?.bom_id !== Number(binding.bomId) ||
      request.payload?.rack_transfers?.length !== 1 ||
      Number(request.payload.rack_transfers[0].rack_id) !== Number(binding.rackId) ||
      request.payload.rack_transfers[0].scanned_qr !== binding.rackQrCode ||
      Number(request.payload.rack_transfers[0].spools_to_load) !== 1) {
    fail('RUN17_REQUEST_CONTRACT_MISMATCH', 'RUN-17 request did not match the one-rack TEST_ONLY incompatibility contract.');
  }
  return request;
}

function observeSingleRun17Request(page, request) {
  const records = [];
  const listener = (observed) => {
    const url = new URL(observed.url());
    const method = String(observed.method()).toUpperCase();
    if (url.origin !== API_ORIGIN || !WRITE_METHODS.has(method)) return;
    let body = null;
    try { body = observed.postDataJSON(); } catch { body = null; }
    records.push(Object.freeze({ method, path: url.pathname, body, resourceType: observed.resourceType() }));
  };
  page.on('request', listener);
  return Object.freeze({
    records,
    stop() { page.off('request', listener); },
    assertExactOne() {
      if (records.length !== 1 || records[0].method !== request.method || records[0].path !== request.path ||
          stableJson(records[0].body) !== stableJson(request.payload) || !['fetch', 'xhr'].includes(records[0].resourceType)) {
        fail('RUN17_REQUEST_OBSERVATION_MISMATCH', 'RUN-17 did not emit exactly the single expected authenticated application request.');
      }
    },
  });
}

function classifyRun17Outcome({ preflightPassed, preconditionPassed, requestCount, response, beforeFingerprint, afterFingerprint, afterReadbackError, bomCode }) {
  if (!preflightPassed || !preconditionPassed) return 'BLOCKED';
  if (requestCount !== 1 || afterReadbackError || !afterFingerprint) return 'PARTIAL';
  const code = apiData(response?.body)?.code || response?.body?.code || response?.body?.error?.code;
  const expectedMessage = `El PTI seleccionado no está configurado en la ficha ${bomCode}. Revisa el PTI y la posición requerida antes de transferirlo.`;
  const exactDomainRejection = typeof bomCode === 'string' && bomCode.length > 0 &&
    response?.body?.success === false && response.body.message === expectedMessage &&
    (!code || code === 'PTI_NOT_IN_SELECTED_BOM');
  if (response?.status === 409 && exactDomainRejection && beforeFingerprint === afterFingerprint) return 'PASS';
  return 'PARTIAL';
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function serializeRun17Evidence(evidence) {
  if (!evidence || evidence.runId !== 'RUN-17' || !['PASS', 'PARTIAL', 'BLOCKED'].includes(evidence.status)) {
    fail('RUN17_EVIDENCE_INVALID', 'Only completed RUN-17 evidence can be sealed.');
  }
  const document = {
    run_id: 'RUN-17',
    generated_at: new Date().toISOString(),
    ...evidence,
  };
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return Object.freeze({ document, bytes, sha256 });
}

function persistRun17EvidenceOnce(evidence, {
  localAppData = path.join(os.homedir(), 'AppData', 'Local'),
} = {}) {
  const serialized = serializeRun17Evidence(evidence);
  const localAppDataRoot = path.resolve(localAppData);
  const expectedLocalAppDataRoot = path.resolve(os.homedir(), 'AppData', 'Local');
  if (localAppDataRoot.toLowerCase() !== expectedLocalAppDataRoot.toLowerCase()) {
    fail('RUN17_EVIDENCE_ROOT_REJECTED', 'RUN-17 evidence must be written under the approved local AppData store.');
  }
  const protectedRoot = path.resolve(localAppDataRoot, 'TraceFlow', 'qa-industrial');
  const evidenceDirectory = path.resolve(protectedRoot, 'runs-20261214');
  const repositoryRoot = path.resolve(__dirname, '..', '..');
  if (isWithin(repositoryRoot, evidenceDirectory) || /\\OneDrive(?:\\|$)/i.test(evidenceDirectory)) {
    fail('RUN17_EVIDENCE_ROOT_REJECTED', 'RUN-17 evidence destination must remain outside Git and OneDrive.');
  }
  fs.mkdirSync(evidenceDirectory, { recursive: true, mode: 0o700 });
  const realProtectedRoot = fs.realpathSync(protectedRoot);
  const realEvidenceDirectory = fs.realpathSync(evidenceDirectory);
  if (!isWithin(realProtectedRoot, realEvidenceDirectory)) {
    fail('RUN17_EVIDENCE_ROOT_REJECTED', 'RUN-17 evidence directory resolves outside the protected local TraceFlow store.');
  }

  const artifactPath = path.join(realEvidenceDirectory, 'run-17.json');
  const hashPath = `${artifactPath}.sha256`;
  for (const target of [artifactPath, hashPath]) {
    try {
      fs.lstatSync(target);
      fail('RUN17_EVIDENCE_EXISTS', 'RUN-17 evidence already exists; refusing to overwrite or append.');
    } catch (error) {
      if (error?.code === 'RUN17_EVIDENCE_EXISTS') throw error;
      if (error?.code !== 'ENOENT') fail('RUN17_EVIDENCE_PATH_INVALID', 'RUN-17 evidence destination could not be checked safely.');
    }
  }

  let artifactFd;
  try {
    artifactFd = fs.openSync(artifactPath, 'wx', 0o600);
    fs.writeFileSync(artifactFd, serialized.bytes);
    fs.fsyncSync(artifactFd);
  } catch {
    fail('RUN17_EVIDENCE_WRITE_FAILED', 'RUN-17 evidence could not be written once to the protected store.');
  } finally {
    if (artifactFd != null) fs.closeSync(artifactFd);
  }

  try {
    const hashFd = fs.openSync(hashPath, 'wx', 0o600);
    try {
      fs.writeFileSync(hashFd, `${serialized.sha256}  run-17.json\n`, 'utf8');
      fs.fsyncSync(hashFd);
    } finally {
      fs.closeSync(hashFd);
    }
  } catch {
    // Preserve the already-written artifact; never remove or rewrite it.
    fail('RUN17_EVIDENCE_HASH_WRITE_FAILED', 'RUN-17 artifact was preserved, but its write-once SHA-256 sidecar could not be created.');
  }
  return Object.freeze({ artifactPath, hashPath, sha256: serialized.sha256, writeOnce: true });
}

async function executeRun17NegativeApi({
  page,
  plan,
  binding,
  api = page && createApplicationSessionClient(page),
  expectedInstanceId = readIndustrialExpectedInstanceId(),
  preflight = industrialGlobalSetup,
} = {}) {
  const evidence = {
    runId: 'RUN-17',
    status: 'BLOCKED',
    certified: false,
    requestCount: 0,
    beforeFingerprint: null,
    afterFingerprint: null,
    beforeSnapshot: null,
    afterSnapshot: null,
    fixtureBinding: null,
    operationResponse: null,
    afterReadbackError: null,
  };
  let postAttempted = false;
  let resolvedBinding;
  let request;
  let before;

  try {
    if (!page || !api || !plan || plan.format !== FORMAT || plan.formatVersion !== VERSION || plan.runId !== 'RUN-17' ||
        plan.status !== 'READY_FOR_TARGET_PREFLIGHT' || plan.fixtureValues?.testOnly !== true || plan.databaseWrites !== false) {
      fail('FIXTURE_PLAN_BLOCKED', 'RUN-17 requires a complete, versioned, offline TEST_ONLY plan.');
    }
    await preflight();
    const health = await api.get('/api/health/test-target');
    const target = assertIndustrialTargetResponse(health.status, health.body, expectedInstanceId);
    const auth = await api.get('/api/auth/me');
    if (auth.status !== 200) fail('ACTOR_AUTHENTICATION_FAILED', 'RUN-17 requires a successful authenticated actor readback.');
    const actor = verifyOperator(auth.body);
    resolvedBinding = binding || await discoverFixtureBinding('RUN-17', plan, api);
    requireTestOnlyBinding(resolvedBinding, plan);
    evidence.target = target;
    evidence.actor = actor;
    evidence.fixtureBinding = Object.freeze({ fixtureId: resolvedBinding.fixtureId, namespace: resolvedBinding.fixtureNamespace, readSource: resolvedBinding.readSource });
    request = buildRun17OperationRequest(plan, resolvedBinding);
    before = await readRun17(api, resolvedBinding, plan);
    assertRun17Before(before, plan);
    assertAllowedActionIfExposed(auth.body, request.path, ['load-creel', 'load_creel']);
    assertAllowedActionIfExposed(before, request.path, ['load-creel', 'load_creel']);
    evidence.beforeFingerprint = fingerprint(before);
    evidence.beforeSnapshot = before;
    evidence.preconditionPassed = true;
  } catch (error) {
    evidence.blocker = String(error?.code || 'RUN17_PREFLIGHT_BLOCKED');
    evidence.status = 'BLOCKED';
    return Object.freeze(evidence);
  }

  let response;
  const observer = observeSingleRun17Request(page, request);
  postAttempted = true;
  try {
    // Exactly one invocation. A transport/response ambiguity is terminal; this
    // lane deliberately contains no retry and no fixture cleanup path.
    response = await api.postOnce(request.path, request.payload);
    evidence.operationResponse = response;
  } catch (error) {
    response = { status: null, body: null, transportError: String(error?.code || 'RUN17_POST_FAILED') };
    evidence.operationResponse = response;
  } finally {
    observer.stop();
  }
  evidence.postAttempted = postAttempted;
  evidence.requestCount = observer.records.length;
  if (observer.records.length === 1) evidence.observedRequest = observer.records[0];
  try {
    observer.assertExactOne();
    evidence.requestObserved = true;
  } catch (error) {
    evidence.requestObservationError = String(error?.code || 'RUN17_REQUEST_OBSERVATION_MISMATCH');
  }

  let after;
  try {
    after = await readRun17(api, resolvedBinding, plan);
    evidence.afterFingerprint = fingerprint(after);
    evidence.afterSnapshot = after;
    evidence.snapshotUnchanged = evidence.beforeFingerprint === evidence.afterFingerprint;
  } catch (error) {
    evidence.afterReadbackError = String(error?.code || 'RUN17_AFTER_READBACK_FAILED');
  }

  evidence.status = classifyRun17Outcome({
    preflightPassed: true,
    preconditionPassed: true,
    requestCount: evidence.requestCount,
    response,
    beforeFingerprint: evidence.beforeFingerprint,
    afterFingerprint: evidence.afterFingerprint,
    afterReadbackError: evidence.afterReadbackError,
    bomCode: plan.fixtureValues.bom.code,
  });
  if (!evidence.requestObserved || response?.transportError || !evidence.snapshotUnchanged) evidence.status = 'PARTIAL';
  evidence.certified = false;
  return Object.freeze(evidence);
}

module.exports = {
  UI_ORIGIN,
  API_ORIGIN,
  createApplicationSessionClient,
  buildRun17OperationRequest,
  assertRun17Before,
  readRun17,
  fingerprint,
  classifyRun17Outcome,
  serializeRun17Evidence,
  persistRun17EvidenceOnce,
  executeRun17NegativeApi,
};
