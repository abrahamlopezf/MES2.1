'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fixtures = require('../../backend/src/scripts/qa-industrial-admin/industrial-scenario-fixtures.v1.cjs');
const run17 = require('./run17-negative-api.v1.cjs');

const INSTANCE_ID = '00000000-0000-4000-8000-000000000017';

function makeFixtureState(plan) {
  const fixture = plan.fixtureValues;
  const scannedPti = { id: 17171, code: fixture.scannedPti.code, is_active: true };
  const compatiblePti = { id: 17172, code: fixture.compatiblePti.code, is_active: true };
  const rack = {
    id: 501,
    rack_code: fixture.access.rackRef,
    qr_code: fixture.inputQr.qrRef,
    current_pti_product_id: 17171,
    currentPtiProduct: scannedPti,
    current_quantity: 1,
    destination_route: 'TELARES_ROLLO',
    destination_subarea_id: 77,
    status: 'DISPONIBLE',
  };
  const loom = {
    id: 601,
    code: fixture.access.loomRef,
    is_active: true,
    subarea_id: 77,
    supported_pti_types: [17171],
    supported_bom_ids: [701],
  };
  const bom = {
    id: 701,
    code: fixture.bom.code,
    is_active: true,
    is_provisional: false,
    subarea_id: 77,
    items: [{ pti_product_id: compatiblePti.id, ptiProduct: compatiblePti }],
  };
  return { rack, loom, bom, scannedPti, compatiblePti, wip: { items: [] }, trace: [{ qr_code: fixture.inputQr.qrRef }] };
}

function targetBody() {
  return { data: {
    verified: true,
    profile: 'industrial-disposable',
    database: 'sistema_enterprise_qa_industrial_disposable',
    host: '127.0.0.1',
    port: 5432,
    runtimeRole: 'traceflow_test_disposable_app',
    owner: 'traceflow_test_disposable_migrator',
    marker: 'traceflow-qa-industrial-disposable-v1',
    instanceId: INSTANCE_ID,
  } };
}

function makeHarness({ postResponse, failAfterRead = false } = {}) {
  const plan = fixtures.buildFixturePlan('RUN-17', 'EXEC-OFFLINE-17');
  postResponse ||= { status: 409, body: { success: false, message: `El PTI seleccionado no está configurado en la ficha ${plan.fixtureValues.bom.code}. Revisa el PTI y la posición requerida antes de transferirlo.`, errors: [] } };
  const state = makeFixtureState(plan);
  const listeners = new Map();
  const calls = { posts: 0, reads: 0 };
  const page = {
    url: () => `${run17.UI_ORIGIN}/telares`,
    evaluate: async () => { throw new Error('The injected test client must avoid browser evaluation.'); },
    on(event, listener) { listeners.set(event, listener); },
    off(event) { listeners.delete(event); },
    emit(event, value) { listeners.get(event)?.(value); },
  };
  const api = {
    async get(path) {
      calls.reads += 1;
      if (failAfterRead && calls.posts > 0 && path.startsWith('/api/qr/codes?')) {
        return { status: 503, body: null };
      }
      if (path === '/api/health/test-target') return { status: 200, body: targetBody() };
      if (path === '/api/auth/me') return { status: 200, body: { data: { id: 17, role: { code: 'OPERADOR_TELARES' }, permissions: ['qr.read'] } } };
      if (path === '/api/telares/pti-racks') return { status: 200, body: { data: [state.rack] } };
      if (path === '/api/telares/looms') return { status: 200, body: { data: [state.loom] } };
      if (path === '/api/telares/boms') return { status: 200, body: { data: [state.bom] } };
      if (path === '/api/telares/wip-summary') return { status: 200, body: { data: state.wip } };
      if (path.startsWith('/api/extrusion/pti-products?')) {
        const query = new URLSearchParams(path.split('?')[1] || '');
        const code = query.get('search');
        return { status: 200, body: { success: true, data: [state.scannedPti, state.compatiblePti].filter((row) => row.code === code) } };
      }
      if (path.startsWith('/api/qr/codes?')) return { status: 200, body: { data: { items: [
        { id: 801, qr_code: plan.fixtureValues.inputQr.qrRef, batch_id: 72, is_active: true, status: 'ASSIGNED', assigned_area: { code: 'TELARES' } },
      ] } } };
      if (path.startsWith('/api/traceability/scan/')) return { status: 200, body: { message: {
        qr: { id: 801, code: plan.fixtureValues.inputQr.qrRef, batch_id: 72 }, traceability_events: state.trace,
      } } };
      return { status: 404, body: null };
    },
    async postOnce(path, payload) {
      calls.posts += 1;
      page.emit('request', {
        url: () => `${run17.API_ORIGIN}${path}`,
        method: () => 'POST',
        postDataJSON: () => payload,
        resourceType: () => 'xhr',
      });
      return postResponse;
    },
  };
  return { page, api, plan, state, calls };
}

test('RUN-17 negative API lane passes only exact 409 and identical application snapshots', async () => {
  const harness = makeHarness();
  const result = await run17.executeRun17NegativeApi({
    ...harness,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => true,
  });

  assert.equal(result.status, 'PASS');
  assert.equal(result.certified, false);
  assert.equal(result.requestCount, 1);
  assert.equal(result.requestObserved, true);
  assert.equal(result.operationResponse.status, 409);
  assert.equal(result.beforeFingerprint, result.afterFingerprint);
  assert.equal(harness.calls.posts, 1);
  assert.equal(harness.calls.reads > 0, true);
});

test('RUN-17 never retries or cleans up after an unexpected successful response', async () => {
  const harness = makeHarness({ postResponse: { status: 200, body: { ok: true } } });
  const result = await run17.executeRun17NegativeApi({
    ...harness,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => true,
  });

  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.requestCount, 1);
  assert.equal(harness.calls.posts, 1);
  assert.equal(result.beforeFingerprint, result.afterFingerprint);
});

test('RUN-17 retains PARTIAL when its post-request snapshot cannot be read', async () => {
  const harness = makeHarness({ failAfterRead: true });
  const result = await run17.executeRun17NegativeApi({
    ...harness,
    expectedInstanceId: INSTANCE_ID,
    preflight: async () => true,
  });

  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.requestCount, 1);
  assert.equal(harness.calls.posts, 1);
  assert.equal(result.afterReadbackError, 'READ_API_FAILED');
  assert.equal(result.afterFingerprint, null);
});

test('RUN-17 application client path contains no token access or handcrafted auth header', () => {
  const source = run17.createApplicationSessionClient.toString();
  assert.doesNotMatch(source, /localStorage|Authorization/);
  assert.match(source, /\/src\/api\/axiosClient\.js/);
});

test('RUN-17 application session client has a one-POST latch', async () => {
  let evaluateCalls = 0;
  const page = {
    url: () => `${run17.UI_ORIGIN}/telares`,
    evaluate: async () => { evaluateCalls += 1; return { status: 409, body: { code: 'PTI_NOT_IN_SELECTED_BOM' } }; },
  };
  const api = run17.createApplicationSessionClient(page);
  const plan = fixtures.buildFixturePlan('RUN-17', 'EXEC-LATCH-17');
  const binding = {
    testOnly: true,
    testOnlyMarker: 'TEST_ONLY',
    fixtureId: plan.fixtureId,
    fixtureNamespace: plan.namespace,
    persisted: true,
    readSource: 'APPLICATION_READBACK',
    loomId: 601,
    rackId: 501,
    bomId: 701,
    rackQrCode: plan.fixtureValues.inputQr.qrRef,
  };
  await api.postOnce(`/api/telares/looms/${binding.loomId}/load-creel`, {
    rack_transfers: [{ rack_id: binding.rackId, scanned_qr: binding.rackQrCode, spools_to_load: 1 }],
    bom_id: binding.bomId,
  });
  await assert.rejects(() => api.postOnce(`/api/telares/looms/${binding.loomId}/load-creel`, {}), { code: 'RUN17_POST_LATCHED' });
  assert.equal(evaluateCalls, 1);
});

test('RUN-17 evidence serializer creates a detached SHA-256 without persisting during tests', () => {
  const serialized = run17.serializeRun17Evidence({ runId: 'RUN-17', status: 'PARTIAL', certified: false });
  const crypto = require('node:crypto');
  assert.equal(serialized.sha256, crypto.createHash('sha256').update(serialized.bytes).digest('hex'));
  assert.equal(serialized.document.run_id, 'RUN-17');
  assert.equal(serialized.document.status, 'PARTIAL');
  assert.equal(Buffer.isBuffer(serialized.bytes), true);
});

