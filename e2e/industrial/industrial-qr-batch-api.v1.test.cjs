'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performIndustrialQrBatch, assertRequest, validateQrJournal } = require('./industrial-qr-batch-api.v1.cjs');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');

const id = '12345678-1234-4123-8123-123456789abc';
const base = { runId: 'RUN-11', namespace: `TEST_ONLY:TF-RUN-11-${id}`, area: 'ALMACEN', quantity: 2, label: 'receipt QRs' };
const ok = (value, status = 200) => ({ status, body: { success: true, data: value } });

function harness(overrides = {}) {
  const calls = [], events = [];
  const input = { ...base, ...overrides.input };
  const payload = assertRequest(input);
  const area = { id: 1, code: 'ALMACEN', is_active: true };
  const batch = { id: 81, quantity: input.quantity, notes: payload.notes, assigned_area: area };
  const codes = Array.from({ length: input.quantity }, (_, i) => ({
    id: 100 + i, qr_code: `ALM-${i + 1}`, batch_id: 81, status: 'UNASSIGNED',
    batch_assigned_area_id: 1,
  }));
  const request = async (actor, method, route, body) => {
    calls.push({ actor, method, route, body });
    if (route === '/api/health/test-target') return ok({ ...TARGET_IDENTITY, instanceId: id, verified: true });
    if (route === '/api/auth/me') {
      if (actor === 'warehouse') return ok(overrides.admin || { id: 5, role: { code: 'ADMIN_ALM' }, area, permissions: ['qr.generate'] });
      return ok(overrides.process || { id: 6, role: { code: 'SUPERVISOR_EXTRUSION' }, area: { code: 'EXTRUSION' }, permissions: ['qr.read'] });
    }
    if (route === '/api/areas') return ok([area]);
    if (route === '/api/qr/batches?limit=500') return ok({ items: overrides.batches || [] });
    if (method === 'POST') return overrides.response || ok({ batch }, 201);
    if (route.startsWith('/api/qr/identity-requests/available-codes?')) return ok({ total: codes.length, items: overrides.codes || codes });
    throw new Error(`Unexpected request: ${route}`);
  };
  const journal = async (event) => { events.push(event); if (overrides.journalFailure) throw new Error('journal failed'); };
  return { calls, events, run: () => performIndustrialQrBatch({ ...input, request, journal, expectedInstanceId: id }) };
}

test('accepts exact approved run namespaces and rejects cross-run or arbitrary suffixes', () => {
  const legacy = `TFQA-CERT-EXT-V2-${id}-RUNS-06-07-COLOR-ISOLATED-V3`;
  for (const runId of ['RUN-06', 'RUN-07']) assert.equal(assertRequest({ ...base, runId, namespace: legacy }).quantity, 2);
  assert.throws(() => assertRequest({ ...base, runId: 'RUN-11', namespace: legacy }));
  assert.throws(() => assertRequest({ ...base, runId: 'RUN-07', namespace: `${legacy}-OTHER` }));
  assert.equal(assertRequest(base).area_code, 'ALMACEN');
  for (const runId of ['RUN-04', 'RUN-05']) {
    assert.equal(assertRequest({ ...base, runId, namespace: `TEST_ONLY:TF-${runId}-${id}` }).quantity, 2);
  }
  for (const runId of ['RUN-12', 'RUN-13']) {
    assert.equal(assertRequest({ ...base, runId,
      namespace: `TEST_ONLY:TF-RUN-06-${id}-RUNS-06-07-COLOR-ISOLATED-V3-${runId}-PREP` }).quantity, 2);
  }
  assert.throws(() => assertRequest({ ...base, namespace: `${base.namespace}-OTHER` }));
  assert.throws(() => assertRequest({ ...base, runId: 'RUN-04' }));
  assert.throws(() => assertRequest({ ...base, quantity: 500 }));
});

test('RUN-01 TELARES requires the exact namespace and global manager plus a separate warehouse listing actor', async () => {
  const input = { ...base, runId: 'RUN-01', namespace: `TEST_ONLY:TF-RUN-01-${id}`, area: 'TELARES' };
  assert.equal(assertRequest(input).nomenclature_prefix, 'CON');
  assert.throws(() => assertRequest({ ...input, runId: 'RUN-04', namespace: `TEST_ONLY:TF-RUN-04-${id}` }));
  assert.throws(() => assertRequest({ ...input, namespace: `${input.namespace}-OTHER` }));
  const calls = [];
  const batch = { id: 81, quantity: 2, notes: assertRequest(input).notes, assigned_area: { id: 3, code: 'TELARES' } };
  const request = async (actor, method, route) => {
    calls.push({ actor, method, route });
    if (route === '/api/health/test-target') return ok({ ...TARGET_IDENTITY, instanceId: id, verified: true });
    if (route === '/api/auth/me') return ok(actor === 'warehouse'
      ? { id: 4, role: { code: 'ADMIN_GENERAL' }, permissions: ['qr.generate'] }
      : actor === 'listing' ? { id: 5, role: { code: 'ADMIN_ALM' }, area: { code: 'ALMACEN' }, permissions: ['qr.generate'] }
        : { id: 6, role: { code: 'SUPERVISOR_EXTRUSION' }, area: { code: 'EXTRUSION' }, permissions: ['qr.read'] });
    if (route === '/api/areas') return ok([{ id: 3, code: 'TELARES', is_active: true }]);
    if (route.includes('/batches?')) return ok({ items: [] });
    if (method === 'POST') return ok({ batch }, 201);
    if (route.includes('/available-codes?')) return ok({ total: 2, items: [1, 2].map((n) =>
      ({ id: n, qr_code: `CON-00000000${n}`, batch_id: 81, status: 'UNASSIGNED', batch_assigned_area_id: 3 })) });
    throw new Error('Unexpected route');
  };
  const result = await performIndustrialQrBatch({ ...input, request, journal: async () => {}, expectedInstanceId: id });
  assert.equal(result.tokens.length, 2);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
  assert.ok(calls.filter((c) => c.route.includes('/available-codes?')).every((c) => c.actor === 'listing'));
});

test('one scoped POST and exact persisted identities verified with warehouse actor', async () => {
  const h = harness();
  const result = await h.run();
  const posts = h.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].actor, 'warehouse');
  assert.deepEqual(posts[0].body, assertRequest(base));
  assert.deepEqual(result.tokens.map((r) => r.code), ['ALM-1', 'ALM-2']);
  assert.ok(h.calls.filter((c) => c.route.includes('/available-codes?')).every((c) => c.actor === 'warehouse'));
  assert.ok(result.tokens.every((token) => token.availableCode.batch_id === 81));
  assert.deepEqual(h.events.map((e) => e.event), ['QR_BATCH_DISPATCH_ARMED', 'QR_BATCH_RESPONSE', 'QR_BATCH_READBACK_VERIFIED']);
});

test('unproven actors, duplicate batches and journal failure prevent dispatch', async () => {
  for (const overrides of [
    { admin: { id: 5, role: { code: 'ADMIN_ALM' }, area: { code: 'ALMACEN' }, permissions: [] } },
    { process: { id: 6, role: { code: 'SUPERVISOR_EXTRUSION' }, area: { code: 'EXTRUSION' }, permissions: [] } },
    { batches: [{ notes: assertRequest(base).notes }] },
    { journalFailure: true },
  ]) {
    const h = harness(overrides);
    await assert.rejects(h.run());
    assert.equal(h.calls.filter((c) => c.method === 'POST').length, 0);
  }
});

test('ambiguous response and failed readback never retry the POST', async () => {
  for (const overrides of [{ response: { status: null, body: null } },
    { codes: [{ id: 1, qr_code: 'X', batch_id: 81, status: 'UNASSIGNED', batch_assigned_area_id: 2 }] }]) {
    const h = harness(overrides);
    await assert.rejects(h.run());
    assert.equal(h.calls.filter((c) => c.method === 'POST').length, 1);
  }
});

test('recovery uses exact read-only proof and never posts', async () => {
  const calls = [];
  const input = { ...base, expectedInstanceId: id, resume: true,
    journal: async () => {}, readBatchProof: async ({ notes, actorId, areaId, quantity }) => {
      assert.equal(notes, assertRequest(base).notes);
      assert.equal(actorId, 5);
      assert.equal(areaId, 1);
      assert.equal(quantity, 2);
      return { id: 81, quantity: 2, notes, assigned_area: { code: 'ALMACEN' } };
    },
    request: async (actor, method, route) => {
      calls.push({ actor, method, route });
      if (route === '/api/health/test-target') return ok({ ...TARGET_IDENTITY, instanceId: id, verified: true });
      if (route === '/api/auth/me') return ok(actor === 'warehouse'
        ? { id: 5, role: { code: 'ADMIN_ALM' }, area: { id: 1, code: 'ALMACEN' }, permissions: ['qr.generate'] }
        : { id: 6, role: { code: 'SUPERVISOR_EXTRUSION' }, area: { code: 'EXTRUSION' }, permissions: ['qr.read'] });
      if (route === '/api/areas') return ok([{ id: 1, code: 'ALMACEN', is_active: true }]);
      if (route.includes('/batches?')) return ok({ items: [] });
      if (route.includes('/available-codes?')) return ok({ total: 2, items: [1, 2].map((n) =>
        ({ id: n, qr_code: `ALM-${n}`, batch_id: 81, status: 'UNASSIGNED', batch_assigned_area_id: 1 })) });
      throw new Error('Unexpected route');
    } };
  const result = await performIndustrialQrBatch(input);
  assert.equal(result.batch.id, 81);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  await assert.rejects(performIndustrialQrBatch({ ...input, readBatchProof: null }));
});

test('a verified journal permits read-only recovery without appending or posting again', async () => {
  const armed = { event: 'QR_BATCH_DISPATCH_ARMED', runId: base.runId, namespace: base.namespace,
    area: base.area, quantity: base.quantity, payload: assertRequest(base) };
  const response = { event: 'QR_BATCH_RESPONSE', status: 201, batchId: 81 };
  const readback = { event: 'QR_BATCH_READBACK_VERIFIED', runId: base.runId, batchId: 81, codes: ['ALM-1', 'ALM-2'] };
  assert.equal(validateQrJournal([armed, response, readback], base), readback);
  assert.throws(() => validateQrJournal([armed, { ...response, status: null }, readback], base));
  assert.throws(() => validateQrJournal([armed, response, { ...readback, batchId: 82 }], base));
  assert.throws(() => validateQrJournal([armed, response, readback, readback], base));
  const calls = [];
  const request = async (actor, method, route) => {
    calls.push(method);
    if (route === '/api/health/test-target') return ok({ ...TARGET_IDENTITY, instanceId: id, verified: true });
    if (route === '/api/auth/me') return ok(actor === 'warehouse'
      ? { id: 5, role: { code: 'ADMIN_ALM' }, area: { id: 1, code: 'ALMACEN' }, permissions: ['qr.generate'] }
      : { id: 6, role: { code: 'SUPERVISOR_EXTRUSION' }, area: { code: 'EXTRUSION' }, permissions: ['qr.read'] });
    if (route === '/api/areas') return ok([{ id: 1, code: 'ALMACEN', is_active: true }]);
    if (route.includes('/batches?')) return ok({ items: [] });
    if (route.includes('/available-codes?')) return ok({ total: 2, items: [1, 2].map((n) =>
      ({ id: n, qr_code: `ALM-${n}`, batch_id: 81, status: 'UNASSIGNED', batch_assigned_area_id: 1 })) });
    throw new Error('Unexpected route');
  };
  const input = { ...base, expectedInstanceId: id, request, resume: true, priorReadback: readback,
    journal: async () => { throw new Error('A verified journal must remain unchanged.'); },
    readBatchProof: async ({ notes, requireUnused }) => {
      assert.equal(requireUnused, true);
      return { id: 81, quantity: 2, notes, assigned_area: { code: 'ALMACEN' } };
    } };
  await performIndustrialQrBatch(input);
  assert.ok(calls.every((method) => method === 'GET'));
  await assert.rejects(performIndustrialQrBatch({ ...input, priorReadback: { ...readback, codes: ['A', 'B'] } }));
});
