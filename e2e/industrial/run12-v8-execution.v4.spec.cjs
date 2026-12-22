'use strict';

// Continues from the sealed V3 pre-dispatch failure and records the RUN-12 TEST_ONLY ingress through the operator UI.
// The scenario remains PARTIAL because the supported ingress records estimated scrap only.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const mix = require('./run12-13-mix-preparation.v6.cjs');
const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const setupV8 = require('./industrial-global-setup.v8.cjs');
const execution = require('./run12-v8-execution-contract.v2.cjs');
const priorExecution = require('./run12-v8-execution-recovery-contract.v4.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const V7_JOURNAL_SHA256 = '277a5d9a56ece04e02f7689c3cd45ab1625988f60202ee43f7d0cd5b60af86b2';
const CONTRACT = Object.freeze({ pieces: 100, goodKg: 90, estimatedScrapKg: 10, remainingKg: 400, rackCapacityPieces: 100 });

function check(ok, message, code = 'RUN12_V8_EXECUTION_V4_GATE') {
  if (!ok) throw Object.assign(new Error(`RUN-12 V8 visible execution blocked: ${message}`), { code });
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function norm(value) { return String(value || '').trim().toUpperCase(); }
function rows(value) { return h.records(value); }
function readProtectedBytes(file, root, label) {
  h.protectedRead(file, root, label);
  const stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === root,
    `${label} is not a regular file in protected storage`);
  return fs.readFileSync(file);
}
function writeOnce(file, value, root) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(path.dirname(fs.realpathSync(file)) === root && fs.lstatSync(file).isFile() && fs.readFileSync(file).equals(bytes),
    'protected execution binding write-once readback failed');
}
function sealJournal(file, root) {
  const digest = sha256(fs.readFileSync(file));
  const sidecar = `${file}.sha256`;
  const fd = fs.openSync(sidecar, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${digest}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(path.dirname(fs.realpathSync(sidecar)) === root && fs.readFileSync(sidecar, 'utf8').trim() === digest,
    'protected execution journal seal readback failed');
  return digest;
}
function verifyRecoveryV7(file, sealFile, root) {
  const raw = readProtectedBytes(file, root, 'immutable V7 recovery journal');
  const sidecar = h.protectedRead(sealFile, root, 'V7 recovery journal seal');
  check(sha256(raw) === V7_JOURNAL_SHA256 && String(sidecar).trim().toLowerCase() === V7_JOURNAL_SHA256,
    'sealed V7 recovery evidence hash differs');
  let events;
  try { events = raw.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { check(false, 'V7 recovery journal is invalid JSON Lines'); }
  const names = ['RECOVERY_V7_PREFLIGHT', 'RECOVERY_V7_ACTIVE_STATE_VERIFIED',
    'RECOVERY_V7_PRIOR_ACTIVATION_COUNTER_DISCREPANCY', 'UI_WRITE_DISPATCH_ARMED',
    'PERSISTED_READBACK_VERIFIED', 'RECOVERY_V7_RACK_PERSISTED',
    'RECOVERY_V7_BINDING_SEALED', 'V7_POST_GUARDS_AND_FINGERPRINT_VERIFIED'];
  check(events.length === names.length && events.every((event, index) => event.event === names[index]) &&
    events[0].target?.database === 'sistema_enterprise_qa_industrial_disposable' &&
    events[0].target?.instanceId === readIndustrialExpectedInstanceId() && events[0].guards === 60 &&
    Number(events[1].queueId) === 7 && events[1].status === 'ACTIVA' && Number(events[1].remainingKg) === 500 &&
    events[1].rackUnassigned === true && Number(events[3].maxCapacityPieces) === 100 &&
    events[3].qrCode === 'EXT-000000054' && Number(events[4].rackId) === Number(events[5].rackId) &&
    Number(events[4].currentPieces) === 0 && Number(events[5].currentPieces) === 0 &&
    Number(events[6].queueId) === 7 && Number(events[6].rackId) === Number(events[5].rackId) &&
    events[6].guards === 60 && events[7].guards === 60,
  'V7 does not prove the exact single rack creation, unchanged active mix, and protection evidence');
  return Object.freeze({ sha256: V7_JOURNAL_SHA256, queueId: 7, rackId: Number(events[5].rackId), rackQr: events[5].rackQr });
}
function assertExecutionArtifactsAbsent(root) {
  for (const name of ['run-12-v8.execution.v4.jsonl', 'run-12-v8.execution.v4.jsonl.sha256']) {
    check(!fs.existsSync(path.join(root, name)), `execution artifact already exists (${name}), refusing a repeat`);
  }
}
async function installNoUnexpectedWrites(context, blocked, state, binding, plan) {
  await context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== API) return route.continue();
    const method = request.method().toUpperCase(), pathname = url.pathname.toLowerCase();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return route.continue();
    if (method === 'POST' && pathname === '/api/auth/login') return route.continue();
    if (method === 'POST' && pathname === '/api/extrusion/rack/scan' && state.stage === 'INGRESS' && state.contextRequests === 0) {
      let payload;
      try { payload = request.postDataJSON(); execution.assertIngressPayload(payload, binding, plan); }
      catch (error) { blocked.push({ method, pathname, reason: error.code || 'PAYLOAD_REJECTED' }); return route.abort('blockedbyclient'); }
      state.contextRequests += 1;
      return route.continue();
    }
    blocked.push({ method, pathname });
    state.append?.({ event: 'V8_EXECUTION_WRITE_BLOCKED_NO_DISPATCH', method, pathname });
    return route.abort('blockedbyclient');
  });
}
async function readSnapshot(page, binding) {
  const qr = encodeURIComponent(binding.mixtureQr), rackQr = encodeURIComponent(binding.rackQrCodes[0]);
  const [shift, queueGroups, container, balance, logs, trace, racks, rackTrace] = await Promise.all([
    h.apiGet(page, '/api/extrusion/shifts/session/active'), h.apiGet(page, '/api/extrusion/queue'),
    h.apiGet(page, `/api/extrusion/mix/containers/${qr}`), h.apiGet(page, `/api/extrusion/mass-balance/${qr}`),
    h.apiGet(page, `/api/extrusion/scrap-logs?mixture_qr=${qr}&limit=200`),
    h.apiGet(page, `/api/traceability/scan/${qr}`), h.apiGet(page, '/api/extrusion/racks'),
    h.apiGet(page, `/api/traceability/scan/${rackQr}`),
  ]);
  return { shift, queueGroups: rows(queueGroups), container: { ...container,
    traceable_item: trace?.traceable_item || container?.traceable_item }, balance, logs: rows(logs), trace,
    racks: rows(racks), rackTrace };
}

test('RUN-12 V8 continues from the sealed V3 failure and preserves PARTIAL for pending actual scrap weighing', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V8_EXECUTION_V4 !== '1', 'Explicit RUN-12 V4 visible ingress opt-in required.');
  check(process.env.TRACEFLOW_RUN12_V8_EXECUTION_V4_REVIEWED === '1' &&
    process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16',
  'reviewed exclusive RUN-12 lease and incoming shift owner are required');
  h.assertProtectedStore();
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const chain = v8.readV8({ expectedInstanceId });
  const plan = v8.resolveRunPlan(chain, 'RUN-12', 'c64a5a6a-f26b-4b95-a0fb-4964c9a69894');
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  assertExecutionArtifactsAbsent(root);
  const recovery = verifyRecoveryV7(path.join(root, 'run-12-v8.recovery.v7.jsonl'),
    path.join(root, 'run-12-v8.recovery.v7.jsonl.sha256'), root);
  const bindingPath = path.join(root, 'run-12-v8.binding.v3.json');
  const bindingBytes = readProtectedBytes(bindingPath, root, 'sealed V8 execution binding');
  const binding = JSON.parse(bindingBytes.toString('utf8'));
  execution.assertBinding({ binding, chain, plan, expectedInstanceId });
  const priorV3 = priorExecution.verifyV3FailureJournal({
    raw: readProtectedBytes(path.join(root, 'run-12-v8.execution.v3.jsonl'), root, 'immutable V3 no-dispatch journal'),
    sidecar: h.protectedRead(path.join(root, 'run-12-v8.execution.v3.jsonl.sha256'), root, 'V3 no-dispatch seal'),
    expected: { instanceId: expectedInstanceId, v8ChainSha256: chain.fileSha256,
      bindingSha256: sha256(bindingBytes), v7RecoverySha256: recovery.sha256, namespace: binding.namespace },
  });
  check(Number(binding.rackId) === recovery.rackId && binding.rackQrCodes[0] === recovery.rackQr &&
    Number(binding.queueId) === recovery.queueId && binding.productionEntryIds.length === 0,
  'the V7 rack binding must be exact, unused, and still contain no production entries');

  const release = h.acquireWriteLock();
  const contexts = [];
  const blockedWrites = [];
  const state = { stage: 'PREFLIGHT', contextRequests: 0, append: null };
  let journal;
  try {
    await setupV8();
    const context = await browser.newContext({ serviceWorkers: 'block' });
    contexts.push(context); context.setDefaultTimeout(15000); context.setDefaultNavigationTimeout(15000);
    const actor = h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const page = await context.newPage();
    await installNoUnexpectedWrites(context, blockedWrites, state, binding, plan);
    const health = await page.request.get(`${API}/api/health/test-target`, { timeout: 10000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), expectedInstanceId);
    await page.goto(`${UI}/login`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.getByRole('heading', { name: 'Acceso al sistema' }).waitFor({ state: 'visible', timeout: 30000 });
    await h.loginVisible(page, actor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const current = h.assertAuthMe(await h.apiGet(page, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION',
      ['extrusion.formulas.manage', 'qr.read']);
    check(current.userId === Number(binding.supervisorUserId), 'authenticated operator differs from sealed queue owner');
    const before = await readSnapshot(page, binding);
    check(ownsActiveSession(before.shift, current.userId) && Number(before.shift.id) === Number(binding.shiftSessionId),
      'the bound supervisor no longer owns the same open, non-expired shift');
    execution.assertBefore(before, binding);

    const journalFile = path.join(root, 'run-12-v8.execution.v4.jsonl');
    const events = [];
    journal = h.createProtectedJournal(journalFile, { event: 'RUN12_V8_EXECUTION_V4_PREFLIGHT',
      runId: 'RUN-12', target: { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
        host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app',
        owner: 'traceflow_test_disposable_migrator', marker: 'traceflow-qa-industrial-disposable-v1', instanceId: expectedInstanceId },
      v8ChainSha256: chain.fileSha256, bindingSha256: sha256(bindingBytes), v7RecoverySha256: recovery.sha256,
      previousExecutionV3Sha256: priorV3.sha256,
      namespace: binding.namespace, queueId: binding.queueId, rackId: binding.rackId, rackQr: binding.rackQrCodes[0],
      actorUserId: current.userId, shiftSessionId: binding.shiftSessionId, before, guards: 60 });
    const append = event => { events.push(event); journal(event); };
    state.append = append;

    const sourceQueue = before.queueGroups.find(group => Number(group.machine?.id) === Number(binding.extruderId))?.active;
    check(Number(sourceQueue?.id) === Number(binding.queueId), 'the bound queue is not the sole active source queue');
    const scenario = { runId: 'RUN-12', fixtureNamespace: binding.namespace, extruderId: Number(binding.extruderId),
      source: { ...plan.source, ptiProductId: Number(binding.ptiProductId), ptiCode: binding.ptiCode },
      syntheticMeasurementContract: { sourceProduction: { pieces: CONTRACT.pieces, rackCount: 1,
        netWeightKg: CONTRACT.goodKg, estimatedScrapWeightKg: CONTRACT.estimatedScrapKg,
        scrapReason: 'DESPERDICIO_OPERATIVO', rackCapacityPieces: CONTRACT.rackCapacityPieces } } };
    state.stage = 'INGRESS';
    const ingress = await mix.registerSourceProductionThroughUi(page, { scenario, sourceQueue,
      rackQrCodes: binding.rackQrCodes, preexistingRackIds: binding.rackIds,
      journal: event => append({ ...event, runId: 'RUN-12', namespace: binding.namespace }) });
    execution.assertIngressPayload(ingress.payload, binding, plan);
    check(blockedWrites.length === 0 && state.contextRequests <= 1,
      'the QA write guard blocked an unexpected mutation');
    const after = await readSnapshot(page, binding);
    const outcome = execution.assertAfter(after, binding);
    check(outcome.status === 'PARTIAL' && outcome.measuredScrapKg === null && outcome.pendingActualWeighing === true &&
      after.balance.production_entries.length === 1 && after.logs.length === 1,
    'RUN-12 must preserve its honest PARTIAL status until actual scrap weight is recorded');
    append({ event: 'RUN12_V8_EXECUTION_V4_PERSISTED_READBACK', operation: 'RACK_INGRESS',
      responseStatus: 200, productionEntryId: Number(ingress.productionEntry?.id), scrapId: Number(ingress.scrap?.id),
      pieces: CONTRACT.pieces, goodKg: Number(after.balance.good_output_kg), estimatedScrapKg: Number(after.balance.estimated_scrap_kg),
      measuredScrapKg: null, remainingKg: Number(after.balance.remaining_mixture_kg), rackId: Number(binding.rackId),
      productionEntryCount: after.balance.production_entries.length, scrapRecordCount: after.logs.length,
      physicalEvidence: false, certificationStatus: 'PARTIAL', pendingActualWeighing: true });
    await setupV8();
    append({ event: 'RUN12_V8_EXECUTION_V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
      v8ChainSha256: chain.fileSha256, certificationStatus: 'PARTIAL' });
    const digest = sealJournal(journalFile, root);
    check(digest && fs.existsSync(`${journalFile}.sha256`), 'execution evidence did not seal');
  } catch (error) {
    if (journal) {
      try { journal({ event: 'RUN12_V8_EXECUTION_V4_INCOMPLETE_NO_RETRY', code: error.code || 'FAILED',
        blockedWrites: blockedWrites.map(({ method, pathname }) => ({ method, pathname })) }); } catch {}
      try { await setupV8(); journal({ event: 'RUN12_V8_EXECUTION_V4_POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60,
        v8ChainSha256: chain.fileSha256 }); }
      catch (gateError) { try { journal({ event: 'RUN12_V8_EXECUTION_V4_POST_GATE_FAILED', code: gateError.code || 'FAILED' }); } catch {} }
      const journalFile = path.join(root, 'run-12-v8.execution.v4.jsonl');
      if (fs.existsSync(journalFile) && !fs.existsSync(`${journalFile}.sha256`)) {
        try { sealJournal(journalFile, root); } catch {}
      }
    }
    throw error;
  } finally {
    try { for (const context of contexts) await context.close().catch(() => {}); }
    finally { release(); }
  }
});
