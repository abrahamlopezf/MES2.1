'use strict';

const { sealedRun17Scenario } = require('./run17-sealed-scenario.v1.cjs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { readAndVerifyExtensionChainV3 } = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { createApplicationSessionClient, fingerprint } = require('./run17-negative-api.v1.cjs');
const { executeRealNegative } = require('./run17-real-negative.v1.cjs');
const STORE = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001';

function check(value, message) {
  if (!value) throw Object.assign(new Error(message), { code: 'RUN17_REAL_NEGATIVE_BLOCKED' });
}
function one(rows, predicate, label) {
  const matches = rows.filter(predicate);
  check(matches.length === 1, `Exactly one ${label} required.`);
  return matches[0];
}
function observe(page, expected) {
  const records = [];
  const listener = req => {
    const url = new URL(req.url());
    if (url.origin !== API || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method())) return;
    let body;
    try { body = req.postDataJSON(); } catch { body = null; }
    records.push({ method: req.method(), path: url.pathname, body, type: req.resourceType() });
  };
  page.on('request', listener);
  return {
    stop() { page.off('request', listener); },
    assertExactOne() {
      const r = records[0];
      check(records.length === 1 && r.method === expected.method && r.path === expected.path &&
        ['xhr', 'fetch'].includes(r.type) && fingerprint(r.body) === fingerprint(expected.payload), 'Unexpected write observation.');
    },
  };
}

test('RUN-17 rejects the sealed real TEST_ONLY rack without a persisted transfer', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN17_EXECUTE !== '1', 'Explicit RUN-17 execution required.');
  check(process.env.TRACEFLOW_RUN17_REVIEWED === '1' && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-17',
    'An exclusive reviewed RUN-17 lease is required.');
  test.setTimeout(300000);
  h.assertProtectedStore();
  const release = h.acquireWriteLock();
  const contexts = [];
  try {
    const instance = readIndustrialExpectedInstanceId();
    const chain = readAndVerifyExtensionChainV3({ localDataDir: process.env.LOCALAPPDATA, expectedInstanceId: instance });
    const scenario = sealedRun17Scenario(chain);
    check(scenario.status === 'FIXTURE_ONLY_NOT_EXECUTED' && /^[a-f0-9]{12}RUN17$/i.test(scenario.executionKey), 'Invalid sealed catalog.');
    const sealFile = path.join(STORE, `run17-real-rack-binding.v1.${scenario.executionKey}.json`);
    const seal = JSON.parse(h.protectedRead(sealFile, STORE, 'RUN-17 rack binding'));
    const journalFile = path.join(STORE, `run17-preparation.v1.${scenario.executionKey}.journal.jsonl`);
    const events = h.protectedRead(journalFile, STORE, 'RUN-17 preparation journal').trim().split(/\r?\n/).map(JSON.parse);
    check(events.some(e => e.event === 'REAL_RACK_BINDING_WRITTEN' && Number(e.rackId) === Number(seal.rackId) &&
      Number(e.qrId) === Number(seal.qrId) && Number(e.productionEntryId) === Number(seal.productionEntry?.id)), 'Missing matching preparation journal.');
    const drainEvents = h.protectedRead(path.join(STORE, `run17-drain-close.v1.${scenario.executionKey}.journal.jsonl`),
      STORE, 'RUN-17 drain and closure').trim().split(/\r?\n/).map(JSON.parse);
    const closure = drainEvents.at(-1);
    check(drainEvents[0].chainSha256 === chain.fileSha256 && closure?.event === 'CLOSURE_VERIFIED' &&
      Number(closure.rackId) === Number(seal.rackId) && Number(closure.shiftSessionId) === Number(seal.shiftSessionId),
      'Matching verified drain and custody release required.');
    await industrialGlobalSetup();
    for (let i = 0; i < 2; i++) contexts.push(await browser.newContext());
    const [operator, reader] = await Promise.all(contexts.map(c => c.newPage()));
    const health = await reader.request.get(`${API}/api/health/test-target`);
    assertIndustrialTargetResponse(health.status(), await health.json(), instance);
    await h.loginVisible(operator, h.loadActor('OPERADOR_TELARES', 'TELARES'), 'OPERADOR_TELARES', 'TELARES');
    await h.loginVisible(reader, h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const actor = h.assertAuthMe(await h.apiGet(operator, '/api/auth/me'), 'OPERADOR_TELARES', 'TELARES', ['qr.read']);
    const supervisor = h.assertAuthMe(await h.apiGet(reader, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['qr.read']);
    check(actor.userId !== supervisor.userId && supervisor.userId === seal.supervisorUserId, 'Distinct authorized actors required.');
    const api = createApplicationSessionClient(operator);
    async function read() {
      const [racks, looms, boms, ptis, qrs, batches, trace, wip] = await Promise.all([
        h.apiGet(reader, '/api/extrusion/racks'), h.apiGet(reader, '/api/telares/looms'),
        h.apiGet(reader, '/api/telares/boms'), h.apiGet(reader, '/api/extrusion/pti-products?is_active=true'),
        h.apiGet(reader, `/api/qr/codes?search=${encodeURIComponent(seal.rackQrCode)}&limit=500`),
        h.apiGet(reader, '/api/qr/batches?limit=500'),
        h.apiGet(reader, `/api/traceability/scan/${encodeURIComponent(seal.rackQrCode)}`),
        h.apiGet(reader, '/api/telares/wip-summary'),
      ]);
      const qr = one(h.records(qrs), r => r.qr_code === seal.rackQrCode, 'rack QR');
      return {
        rack: one(h.records(racks), r => Number(r.id) === Number(seal.rackId), 'rack'),
        loom: one(h.records(looms), r => Number(r.id) === Number(seal.loomId), 'loom'),
        bom: one(h.records(boms), r => Number(r.id) === Number(seal.bomId), 'BOM'),
        scannedPti: one(h.records(ptis), r => Number(r.id) === Number(scenario.scannedPtiProductId), 'scanned PTI'),
        compatiblePti: one(h.records(ptis), r => Number(r.id) === Number(scenario.compatiblePtiProductId), 'control PTI'),
        qr, batch: one(h.records(batches), r => Number(r.id) === Number(qr.batch_id), 'QR batch'), trace, wip,
      };
    }
    const journal = h.createProtectedJournal(path.join(STORE, `run17-real-negative.v1.${scenario.executionKey}.journal.jsonl`),
      { event: 'PREFLIGHT_VERIFIED', instance, chainSha256: chain.fileSha256, actorId: actor.userId, supervisorId: supervisor.userId, guards: 60 });
    const result = await executeRealNegative({ seal, scenario, instance, chainSha256: chain.fileSha256, read, journal,
      postOnce: (url, payload) => api.postOnce(url, payload), observe: request => observe(operator, request) });
    await industrialGlobalSetup();
    journal({ event: 'POSTFLIGHT_GUARDS_VERIFIED', guards: 60, status: result.status });
    console.log(`RUN-17 real negative ${result.status}; owner certification pending review.`);
    expect(result.status).toBe('PASS');
  } finally {
    for (const context of contexts) await context.close();
    release();
  }
});
