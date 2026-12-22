'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { contract, performIndustrialQrPreview } = require('./industrial-qr-preview.v1.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const id = '12345678-1234-4123-8123-123456789abc';
const namespace = `TEST_ONLY:TF-RUN-11-${id}`;
const input = { runId: 'RUN-11', namespace,
  batch: { id: 81, notes: `[${namespace}] TEST_ONLY RUN-11 receipt QRs`, assigned_area: { id: 1, code: 'ALMACEN' } },
  token: { id: 91, code: 'ALM-000000024' } };
const ok = (data) => ({ status: 200, body: { success: true, data } });
function harness({ response, actor, code } = {}) {
  const calls = [], events = [];
  const request = async (method, route, payload) => {
    calls.push({ method, route, payload });
    if (route === '/api/health/test-target') return ok({ ...TARGET_IDENTITY, instanceId: id, verified: true });
    if (route === '/api/auth/me') return ok(actor || { id: 5, role: { code: 'ADMIN_ALM' },
      area: { id: 1, code: 'ALMACEN' }, permissions: ['qr.generate'] });
    if (route.includes('/available-codes?')) return ok({ total: 1, items: [{ id: 91, batch_id: 81,
      qr_code: code || input.token.code, status: 'UNASSIGNED', batch_assigned_area_id: 1 }] });
    if (method === 'POST') return response || ok({ summary: { quantity: 1 },
      preview: { qr_code: input.token.code, encoded_payload: 'AGY:v2:example-encrypted-payload' } });
    throw new Error('Unexpected request');
  };
  return { calls, events, run: (extra = {}) => performIndustrialQrPreview({ ...input, request,
    expectedInstanceId: id, journal: async (event) => events.push(event), ...extra }) };
}
test('scope rejects unrelated namespaces and non-industrial labels', () => {
  assert.equal(contract(input).qrId, 91);
  const legacy = `TFQA-CERT-EXT-V2-${id}-RUNS-06-07-COLOR-ISOLATED-V3`;
  for (const runId of ['RUN-06', 'RUN-07']) {
    assert.equal(contract({ ...input, runId, namespace: legacy,
      batch: { ...input.batch, notes: `[${legacy}] TEST_ONLY` } }).qrId, 91);
  }
  assert.throws(() => contract({ ...input, runId: 'RUN-11', namespace: legacy,
    batch: { ...input.batch, notes: `[${legacy}] TEST_ONLY` } }));
  assert.throws(() => contract({ ...input, runId: 'RUN-12' }));
  assert.throws(() => contract({ ...input, token: { id: 91, code: 'OTHER' } }));
});

test('RUN-01 TELARES accepts only the exact CON identity and rejects other runs or areas', () => {
  const namespace = `TEST_ONLY:TF-RUN-01-${id}`;
  const scoped = { runId: 'RUN-01', namespace, batch: { id: 81, notes: `[${namespace}] TEST_ONLY`,
    assigned_area: { id: 3, code: 'TELARES' } }, token: { id: 91, code: 'CON-000000024' } };
  assert.equal(contract(scoped).area, 'TELARES');
  assert.throws(() => contract({ ...scoped, token: { id: 91, code: 'EXT-000000024' } }));
  assert.throws(() => contract({ ...scoped, runId: 'RUN-04' }));
});
test('one authorized preview returns encrypted data without logging it', async () => {
  const h = harness(), encoded = await h.run();
  assert.ok(encoded.startsWith('AGY:'));
  assert.equal(h.calls.filter((c) => c.method === 'POST').length, 1);
  assert.deepEqual(h.calls.at(-1).payload, { label_size: '62x55' });
  assert.deepEqual(h.events.map((e) => e.event), ['QR_PREVIEW_DISPATCH_ARMED', 'QR_PREVIEW_VERIFIED']);
  assert.ok(!JSON.stringify(h.events).includes(encoded));
});
test('unproven actor or QR prevents dispatch and ambiguous response never retries', async () => {
  for (const options of [{ actor: { id: 1, role: { code: 'SUPERVISOR_EXTRUSION' } } }, { code: 'ALM-000000025' }]) {
    const h = harness(options);
    await assert.rejects(h.run());
    assert.equal(h.calls.filter((c) => c.method === 'POST').length, 0);
  }
  const h = harness({ response: { status: null, body: null } });
  await assert.rejects(h.run());
  assert.equal(h.calls.filter((c) => c.method === 'POST').length, 1);
});
test('a matching protected cached preview is revalidated without a POST', async () => {
  const encoded = 'AGY:v2:example-encrypted-payload';
  const cached = { runId: input.runId, namespace, batchId: 81, qrId: 91, code: input.token.code, encoded,
    payloadSha256: crypto.createHash('sha256').update(encoded).digest('hex') };
  const h = harness();
  assert.equal(await h.run({ cached }), encoded);
  assert.equal(h.calls.filter((c) => c.method === 'POST').length, 0);
  await assert.rejects(h.run({ cached: { ...cached, payloadSha256: 'wrong' } }));
});
