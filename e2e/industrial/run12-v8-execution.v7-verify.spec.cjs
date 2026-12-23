'use strict';

// Independently verifies the one persisted V8 ingress after V4's post-write assertion mismatch.
// Read-only against the application. It seals local evidence and preserves RUN-12 as PARTIAL.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('@playwright/test');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const v8 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
const setupV8 = require('./industrial-global-setup.v8.cjs');
const execution = require('./run12-v8-execution-contract.v2.cjs');
const priorProof = require('./run12-v8-execution-recovery-contract.v5.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { ownsActiveSession } = require('./run12-13-active-supervisor.v1.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
function check(ok, message, code = 'RUN12_V8_EXECUTION_V7_VERIFY_GATE') {
  if (!ok) throw Object.assign(new Error(`RUN-12 V8 read-only verification blocked: ${message}`), { code });
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function canonicalPath(value) { return path.resolve(value).replace(/[\\/]+$/, '').toLowerCase(); }
function assertProtectedParent(file, root, label) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && !stat.isSymbolicLink() &&
    canonicalPath(fs.realpathSync(path.dirname(file))) === canonicalPath(fs.realpathSync(root)),
    `${label} is outside protected storage or changed file type`);
}
function verifyPriorV5Incomplete(root, instanceId, chain, bindingBytes, v4Sha256) {
  const file = path.join(root, 'run-12-v8.execution.v5.verify.jsonl');
  const bytes = readBytes(file, root, 'immutable V5 verification journal');
  const sidecar = h.protectedRead(`${file}.sha256`, root, 'V5 verification seal');
  const digest = sha256(bytes);
  check(digest === '2b6c5532499606892c812e0ccc99976ca53d628faa6228a56a21f0556ee08146' &&
    String(sidecar).trim() === digest, 'sealed V5 incomplete evidence differs');
  const events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  check(events.length === 3 && events[0].event === 'RUN12_V8_EXECUTION_V5_VERIFY_PREFLIGHT' &&
    events[1].event === 'RUN12_V8_EXECUTION_V5_VERIFY_INCOMPLETE' && events[1].code === 'RUN12_V8_EXECUTION_V5_VERIFY_GATE' &&
    events[2].event === 'RUN12_V8_EXECUTION_V5_VERIFY_POST_GUARDS_AND_FINGERPRINT' && events[2].guards === 60 &&
    events[0].target?.database === 'sistema_enterprise_qa_industrial_disposable' &&
    events[0].target?.instanceId === instanceId && events[0].target?.marker === 'traceflow-qa-industrial-disposable-v1' &&
    events[0].v8ChainSha256 === chain.fileSha256 && events[0].bindingSha256 === sha256(bindingBytes) &&
    events[0].v4ExecutionSha256 === v4Sha256 && events[0].guards === 60,
    'V5 incomplete journal does not match this sealed RUN-12 binding');
  return digest;
}
function verifyPriorV6Incomplete(root, instanceId, chain, bindingBytes, v4Sha256, v5Sha256) {
  const file = path.join(root, 'run-12-v8.execution.v6.verify.jsonl');
  const bytes = readBytes(file, root, 'immutable V6 verification journal');
  const sidecar = h.protectedRead(`${file}.sha256`, root, 'V6 verification seal');
  const digest = sha256(bytes);
  check(digest === '85c533d4f6d2a7ff0752f969da7e718ba9b432c645b47da5d363219866b9f2b0' &&
    String(sidecar).trim() === digest, 'sealed V6 incomplete evidence differs');
  const events = bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  check(events.length === 3 && events[0].event === 'RUN12_V8_EXECUTION_V6_VERIFY_PREFLIGHT' &&
    events[1].event === 'RUN12_V8_EXECUTION_V6_VERIFY_INCOMPLETE' && events[1].code === 'ENOENT' &&
    events[2].event === 'RUN12_V8_EXECUTION_V6_VERIFY_POST_GUARDS_AND_FINGERPRINT' && events[2].guards === 60 &&
    events[0].target?.database === 'sistema_enterprise_qa_industrial_disposable' &&
    events[0].target?.instanceId === instanceId && events[0].target?.marker === 'traceflow-qa-industrial-disposable-v1' &&
    events[0].v8ChainSha256 === chain.fileSha256 && events[0].bindingSha256 === sha256(bindingBytes) &&
    events[0].v4ExecutionSha256 === v4Sha256 && events[0].priorV5VerificationSha256 === v5Sha256 &&
    events[0].guards === 60, 'V6 incomplete journal does not match this sealed RUN-12 binding');
  return digest;
}
function rows(value) { return h.records(value); }
function readBytes(file, root, label) {
  h.protectedRead(file, root, label);
  assertProtectedParent(file, root, label);
  return fs.readFileSync(file);
}
function appendJournal(file, event, root, initial = false) {
  if (initial) {
    check(canonicalPath(fs.realpathSync(path.dirname(file))) === canonicalPath(fs.realpathSync(root)),
      'verification journal parent changed before creation');
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(event)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } else {
    assertProtectedParent(file, root, 'verification journal');
    const fd = fs.openSync(file, 'a');
    try { fs.writeFileSync(fd, `${JSON.stringify(event)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}
function sealJournal(file, root) {
  const digest = sha256(fs.readFileSync(file));
  const sidecar = `${file}.sha256`;
  const fd = fs.openSync(sidecar, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${digest}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  check(canonicalPath(fs.realpathSync(path.dirname(sidecar))) === canonicalPath(root) && fs.readFileSync(sidecar, 'utf8').trim() === digest,
    'verification journal seal readback failed');
  return digest;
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

test('RUN-12 V8 verifies one persisted ingress and its honest PARTIAL status without writes', async ({ browser }) => {
  test.skip(process.env.TRACEFLOW_RUN12_V8_EXECUTION_V7_VERIFY !== '1', 'Explicit RUN-12 read-only verification opt-in required.');
  check(process.env.TRACEFLOW_RUN12_V8_EXECUTION_V7_VERIFY_REVIEWED === '1' &&
    process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-12' &&
    process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16',
  'exclusive reviewed RUN-12 verification lease and bound incoming supervisor identity required');
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId();
  const chain = v8.readV8({ expectedInstanceId: instanceId });
  const plan = v8.resolveRunPlan(chain, 'RUN-12', 'c64a5a6a-f26b-4b95-a0fb-4964c9a69894');
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const outFile = path.join(root, 'run-12-v8.execution.v7.verify.jsonl');
  check(!fs.existsSync(outFile) && !fs.existsSync(`${outFile}.sha256`), 'V6 verification artifact exists, refusing repetition');
  const bindingBytes = readBytes(path.join(root, 'run-12-v8.binding.v3.json'), root, 'sealed V8 binding');
  const binding = JSON.parse(bindingBytes.toString('utf8'));
  execution.assertBinding({ binding, chain, plan, expectedInstanceId: instanceId });
  const v4Bytes = readBytes(path.join(root, 'run-12-v8.execution.v4.jsonl'), root, 'immutable V4 execution journal');
  const v4Seal = h.protectedRead(path.join(root, 'run-12-v8.execution.v4.jsonl.sha256'), root, 'V4 execution seal');
  const v4 = priorProof.verifyV4PartialJournal({ raw: v4Bytes, sidecar: v4Seal, expected: {
    instanceId, v8ChainSha256: chain.fileSha256, bindingSha256: sha256(bindingBytes),
    v7RecoverySha256: '277a5d9a56ece04e02f7689c3cd45ab1625988f60202ee43f7d0cd5b60af86b2',
    v3ExecutionSha256: 'e41d2b5a086421c76d21af8369d19a6effe8a7e86e2c87bf28994fedd4edf7d5',
    namespace: plan.fixtureNamespace,
  } });

  const priorV5Sha256 = verifyPriorV5Incomplete(root, instanceId, chain, bindingBytes, sha256(v4Bytes));
  const priorV6Sha256 = verifyPriorV6Incomplete(root, instanceId, chain, bindingBytes, sha256(v4Bytes), priorV5Sha256);
  const release = h.acquireWriteLock();
  let context;
  let journalStarted = false;
  const blockedWrites = [];
  try {
    await setupV8();
    context = await browser.newContext({ serviceWorkers: 'block' });
    context.setDefaultTimeout(15000);
    await context.route('**/api/**', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== API) return route.continue();
      const method = request.method().toUpperCase();
      if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return route.continue();
      if (method === 'POST' && url.pathname === '/api/auth/login') return route.continue();
      blockedWrites.push({ method, pathname: url.pathname });
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    const health = await page.request.get(`${API}/api/health/test-target`, { timeout: 10000 });
    assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
    const actor = h.loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
    await h.loginVisible(page, actor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const auth = h.assertAuthMe(await h.apiGet(page, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION',
      ['extrusion.formulas.manage', 'qr.read']);
    check(auth.userId === Number(binding.supervisorUserId), 'authenticated supervisor differs from the sealed binding');
    const snapshot = await readSnapshot(page, binding);
    check(ownsActiveSession(snapshot.shift, auth.userId) && Number(snapshot.shift.id) === Number(binding.shiftSessionId),
      'the bound operator no longer owns the same open shift');
    const activeQueue = snapshot.queueGroups.find(group => Number(group.machine?.id) === Number(binding.extruderId))?.active;
    const sourceLink = snapshot.rackTrace?.traceability_links?.parents?.find(parent =>
      String(parent.qrId || '').trim().toUpperCase() === String(binding.mixtureQr).trim().toUpperCase() && parent.link_type === 'TRANSFORMACION');
    const traceEvent = snapshot.rackTrace?.traceability_events?.find(event => event.event_type === 'PRODUCCION_EXTRUSION' &&
      event.entity_type === 'ExtrusionProductionEntry' && String(event.entity_id) === String(snapshot.balance.production_entries?.[0]?.id));
    const readbackEvidence = {
      queue: activeQueue && { id: activeQueue.id, status: activeQueue.status, remaining: activeQueue.container_remaining_quantity_kg },
      balance: { input: snapshot.balance.batch_size_kg, good: snapshot.balance.good_output_kg,
        estimated: snapshot.balance.estimated_scrap_kg, actual: snapshot.balance.actual_scrap_kg,
        totalScrap: snapshot.balance.total_scrap_kg, remaining: snapshot.balance.remaining_mixture_kg,
        variance: snapshot.balance.unexplained_variance_kg, recordCount: snapshot.balance.scrap_records_count,
        entries: snapshot.balance.production_entries?.length, balanceScraps: snapshot.balance.scrap_logs?.length },
      entry: snapshot.balance.production_entries?.[0] && { id: snapshot.balance.production_entries[0].id,
        pieces: snapshot.balance.production_entries[0].pieces, good: snapshot.balance.production_entries[0].net_weight_kg,
        consumed: snapshot.balance.production_entries[0].mixture_consumed_kg, mixture: snapshot.balance.production_entries[0].mixture_qr,
        rackId: snapshot.balance.production_entries[0].rack_id },
      scrap: snapshot.logs?.[0] && { id: snapshot.logs[0].id, category: snapshot.logs[0].category,
        reason: snapshot.logs[0].reason, estimated: snapshot.logs[0].estimated_weight_kg,
        scrapWeight: snapshot.logs[0].scrap_weight_kg, actual: snapshot.logs[0].actual_weight_kg,
        method: snapshot.logs[0].actual_weight_method, consumed: snapshot.logs[0].mixture_consumption_applied,
        loggedBy: snapshot.logs[0].logged_by, notes: snapshot.logs[0].notes },
      rack: snapshot.racks.find(row => Number(row.id) === Number(binding.rackId)) && {
        quantity: snapshot.racks.find(row => Number(row.id) === Number(binding.rackId)).current_quantity,
        pti: snapshot.racks.find(row => Number(row.id) === Number(binding.rackId)).current_pti_product_id },
      link: sourceLink && { quantity_used: sourceLink.quantity_used, quantity_generated: sourceLink.quantity_generated,
        scrap_quantity: sourceLink.scrap_quantity },
      traceEvent: traceEvent && { type: traceEvent.event_type, entityId: traceEvent.entity_id,
        mixtureQr: traceEvent.metadata?.mixture_qr, pti: traceEvent.metadata?.pti_product_id,
        weight: traceEvent.metadata?.net_weight_kg, scrap: traceEvent.metadata?.scrap_weight_kg },
    };
    const outcome = execution.assertAfter(snapshot, binding);
    const entry = snapshot.balance.production_entries[0], scrap = snapshot.logs[0];
    check(blockedWrites.length === 0 && Number(entry.id) === v4.productionEntryId && Number(scrap.id) === v4.scrapId &&
      Number(snapshot.racks.find(row => Number(row.id) === Number(binding.rackId))?.current_quantity) === 100 &&
      outcome.status === 'PARTIAL' && outcome.pendingActualWeighing === true && outcome.measuredScrapKg === null,
    'live readback differs from the single V4 persisted entry or still claims measured scrap');

    appendJournal(outFile, { event: 'RUN12_V8_EXECUTION_V7_VERIFY_PREFLIGHT', runId: 'RUN-12',
      target: { profile: 'industrial-disposable', database: 'sistema_enterprise_qa_industrial_disposable',
        host: '127.0.0.1', port: 5432, runtimeRole: 'traceflow_test_disposable_app',
        owner: 'traceflow_test_disposable_migrator', marker: 'traceflow-qa-industrial-disposable-v1', instanceId },
      v8ChainSha256: chain.fileSha256, bindingSha256: sha256(bindingBytes), v4ExecutionSha256: v4.sha256, priorV5VerificationSha256: priorV5Sha256, priorV6VerificationSha256: priorV6Sha256,
      actorUserId: auth.userId, shiftSessionId: Number(snapshot.shift.id), guards: 60 }, root, true);
    journalStarted = true;
    appendJournal(outFile, { event: 'RUN12_V8_EXECUTION_V7_LIVE_PERSISTED_PARTIAL_VERIFIED', readbackEvidence,
      productionEntryId: Number(entry.id), scrapId: Number(scrap.id), rackId: Number(binding.rackId),
      pieces: Number(entry.pieces), goodKg: Number(snapshot.balance.good_output_kg),
      estimatedScrapKg: Number(snapshot.balance.estimated_scrap_kg), measuredScrapKg: null,
      actualScrapKg: Number(snapshot.balance.actual_scrap_kg), remainingKg: Number(snapshot.balance.remaining_mixture_kg),
      sourceMixtureQr: binding.mixtureQr, rackQr: binding.rackQrCodes[0], productionEntries: snapshot.balance.production_entries.length,
      scrapRecords: snapshot.logs.length, physicalEvidence: false, status: 'PARTIAL',
      pendingActualWeighing: true, v4ContractMismatch: 'The V4 post-dispatch assertion required mixture_qr in a UI payload whose builder binds the active queue by extruder_id.' }, root);
    await setupV8();
    check(blockedWrites.length === 0, 'the read-only verifier observed an unauthorized mutation');
    appendJournal(outFile, { event: 'RUN12_V8_EXECUTION_V7_VERIFY_POST_GUARDS_AND_FINGERPRINT', guards: 60,
      v8ChainSha256: chain.fileSha256, status: 'PARTIAL' }, root);
    const digest = sealJournal(outFile, root);
    check(digest && fs.existsSync(`${outFile}.sha256`), 'read-only verification evidence did not seal');
  } catch (error) {
    if (journalStarted && fs.existsSync(outFile) && !fs.existsSync(`${outFile}.sha256`)) {
      try { appendJournal(outFile, { event: 'RUN12_V8_EXECUTION_V7_VERIFY_INCOMPLETE', code: error.code || 'FAILED' }, root); } catch {}
      try { await setupV8(); appendJournal(outFile, { event: 'RUN12_V8_EXECUTION_V7_VERIFY_POST_GUARDS_AND_FINGERPRINT',
        guards: 60, v8ChainSha256: chain.fileSha256 }, root); } catch {}
      try { sealJournal(outFile, root); } catch {}
    }
    throw error;
  } finally {
    try { await context?.close().catch(() => {}); }
    finally { release(); }
  }
});


