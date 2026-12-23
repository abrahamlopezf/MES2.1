'use strict';

// RUN-07 TEST_ONLY prerequisites are created only by existing visible forms.
// This opt-in preparation does not call database writes or invoke SQL.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, readField, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const extensionV3 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const extensionV5 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
const run07 = require('./run07-production-change.visible.v5.cjs');
const provisioner = require('./run07-production-change.provisioner.v5.cjs');
const { validateWarehouseObserverIdentity } = require('./warehouse-observer.cjs');
const { loadWarehouseAdminCredentials } = require('./run11-visible-runner.v2.cjs');
const { createIndustrialQrBatch } = require('./industrial-qr-batch-api.v1.cjs');
const { previewIndustrialQr } = require('./industrial-qr-preview.v1.cjs');
const { assertIsolatedRackAllocation } = require('./industrial-rack-allocation-guard.v1.cjs');
const { loadMixApprover: loadSealedMixApprover, assertSeparateApprover } = require('./run-mix-approver.v4.cjs');
const { fulfillOrder } = require('./run04-05-odc-ui.v3.cjs');

const LOCAL = process.env.LOCALAPPDATA || '';
const STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const APPROVAL_STORE = path.resolve(LOCAL, 'TraceFlow');
const ACTOR_FILE = path.join(STORE, 'industrial-accounts.env');
const APPROVAL_FILE = path.join(LOCAL, 'TraceFlow', 'qa-access-credentials', 'qa-manual-access.txt');
const API = provisioner.API_ORIGIN;
const UI = provisioner.UI_ORIGIN;
const REQUIRED_LOCAL_APP_DATA = 'C:\\Users\\maicr\\AppData\\Local';
const WORKSPACE_ROOT = path.resolve(__dirname, '../..');
const BINDING_FILE = path.join(STORE, 'run07-production-change-binding.v5.json');
const OPERATION_LOCK_FILE = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
const ENABLED = process.env.TRACEFLOW_RUN07_PREP_VISIBLE === '1';
const REVIEWED = process.env.TRACEFLOW_RUN07_REVIEWED === '1';
const WRITE_LEASE = process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-07';
const READ_ONLY = process.env.TRACEFLOW_RUN07_READONLY === '1';
const readOnlyGate = require('./run07-readonly-gate.v1.cjs');
const SEAL_READBACK = readOnlyGate.assertSealMode(process.env);
const HASH = (value) => crypto.createHash('sha256').update(value).digest('hex');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function normalized(value) { return String(value || '').trim().toUpperCase(); }
function responseData(body) { return body?.data?.data ?? body?.data ?? body; }
function records(payload) {
  const value = responseData(payload);
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records', 'tokens', 'lotes']) if (Array.isArray(value?.[key])) return value[key];
  return [];
}
function roundKg(value) { return Number(Number(value).toFixed(3)); }

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function protectedRead(file, allowedRoot, label) {
  try {
    const realRoot = fs.realpathSync(allowedRoot);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(realRoot, realFile) ||
        isInside(fs.realpathSync(WORKSPACE_ROOT), realFile)) throw new Error('protected path check failed');
    return fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    fail('RUN07_PROTECTED_INPUT_UNAVAILABLE', `${label} is unavailable or outside the protected local TraceFlow store.`);
  }
}

function assertProtectedStore() {
  if (path.win32.normalize(LOCAL).toLowerCase() !== path.win32.normalize(REQUIRED_LOCAL_APP_DATA).toLowerCase()) {
    fail('RUN07_PROTECTED_STORE_ROOT_MISMATCH', 'RUN-07 requires the authorized user LOCALAPPDATA root; no UI operation was attempted.');
  }
  const realStore = fs.realpathSync(STORE);
  if (!isInside(fs.realpathSync(LOCAL), realStore) || isInside(fs.realpathSync(WORKSPACE_ROOT), realStore)) {
    fail('RUN07_PROTECTED_STORE_INVALID', 'RUN-07 evidence store is not a protected path outside the repository.');
  }
}

function loadActor(role, area) {
  const source = protectedRead(ACTOR_FILE, STORE, 'Protected TEST_ONLY industrial actor credentials');
  const matches = parseProfileAccounts(source).filter((account) => roleCode(account.role) === role && areaCode(account.area) === area &&
    (role === 'SUP_ALM' ? /^qa_/i : /^qa_release_/i).test(account.username || '') && account.password);
  if (matches.length !== 1) fail('RUN07_ACTOR_AMBIGUOUS', `Protected TEST_ONLY actor ${role}/${area} is missing or ambiguous; no UI operation was attempted.`);
  return matches[0];
}

function loadMixApprover() {
  return loadSealedMixApprover(LOCAL);
}

function acquireWriteLock() {
  const token = `${process.pid}:${crypto.randomUUID()}`;
  let fd;
  try { fd = fs.openSync(OPERATION_LOCK_FILE, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail('RUN07_WRITE_LOCK_HELD', 'Another industrial QA writer holds the serialization lease; no RUN-07 UI action was attempted.');
    throw error;
  }
  fs.writeFileSync(fd, token, 'utf8');
  fs.fsyncSync(fd);
  return () => {
    try {
      fs.closeSync(fd);
      if (fs.readFileSync(OPERATION_LOCK_FILE, 'utf8') === token) fs.unlinkSync(OPERATION_LOCK_FILE);
    } catch { /* Fail closed on a stale lock; a human coordinator can inspect it. */ }
  };
}

function createProtectedJournal(file, initialEvent) {
  const root = fs.realpathSync(STORE);
  if (fs.existsSync(file)) {
    if (process.env.TRACEFLOW_RUN07_RESUME_PREFLIGHT !== '1') fail('RUN07_PREP_JOURNAL_EXISTS', 'RUN-07 preparation journal already exists; duplicate UI setup is refused.');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, fs.realpathSync(file))) {
      fail('RUN07_PREP_JOURNAL_PATH_INVALID', 'RUN-07 preflight journal is outside the protected store.');
    }
    const events = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const { timestamp: priorTimestamp, ...priorIdentity } = events[0] || {};
    const { timestamp: currentTimestamp, ...currentIdentity } = initialEvent;
    const incoming = process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16';
    if (incoming) {
      delete priorIdentity.supervisorUserId;
      delete priorIdentity.shiftSessionId;
      delete currentIdentity.supervisorUserId;
      delete currentIdentity.shiftSessionId;
    }
    if (events.length !== 1 || events[0].event !== 'PREFLIGHT_VERIFIED' || !Number.isFinite(Date.parse(priorTimestamp)) ||
        canonicalJson(priorIdentity) !== canonicalJson(currentIdentity)) {
      fail('RUN07_PREP_RESUME_UNSAFE', 'Only the identical, preflight-only RUN-07 journal can be resumed.');
    }
    for (const label of ['material inputs', 'mix containers', 'PTI racks']) {
      const key = HASH(`RUN-07\n${initialEvent.namespace}\n${label}`).slice(0, 24);
      if (fs.existsSync(path.join(STORE, `run-07-qr-api.${key}.journal.jsonl`))) {
        fail('RUN07_PREP_RESUME_UNSAFE', 'A RUN-07 QR journal exists; inspect its outcome before a new attempt.');
      }
    }
    const nextFile = file.replace(/\.journal\.jsonl$/, `.resume-${Number(initialEvent.shiftSessionId)}.journal.jsonl`);
    if (nextFile === file || fs.existsSync(nextFile)) fail('RUN07_PREP_RESUME_UNSAFE', 'A linked RUN-07 attempt already exists.');
    return createProtectedJournal(nextFile, { ...initialEvent, resumedFromSha256: HASH(fs.readFileSync(file)),
      previousSupervisorUserId: events[0].supervisorUserId, previousShiftSessionId: events[0].shiftSessionId });
  }
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(initialEvent)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (error.code === 'EEXIST') fail('RUN07_PREP_JOURNAL_EXISTS', 'RUN-07 preparation journal already exists; duplicate UI setup is refused.');
    throw error;
  }
  const real = fs.realpathSync(file);
  if (!isInside(root, real) || isInside(fs.realpathSync(WORKSPACE_ROOT), real) || !fs.lstatSync(file).isFile()) {
    fail('RUN07_PREP_JOURNAL_PATH_INVALID', 'RUN-07 preparation evidence was not created in the protected local store.');
  }
  return (event) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, fs.realpathSync(file))) {
      fail('RUN07_PREP_JOURNAL_PATH_INVALID', 'RUN-07 append-only journal changed path or file type.');
    }
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { encoding: 'utf8' });
    const appendFd = fs.openSync(file, 'a');
    try { fs.fsyncSync(appendFd); } finally { fs.closeSync(appendFd); }
  };
}

async function createPreparationJournal(file, initialEvent, receiptContract) {
  if (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_INGRESS === '1' && process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_RACK !== '1') {
    fail('RUN07_PAIR_UNSAFE','Persisted ingress recovery requires the complete linked rack history.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_RACK === '1' && process.env.TRACEFLOW_RUN07_RESUME_FAILED_RACK !== '1') {
    fail('RUN07_PAIR_UNSAFE','Persisted rack recovery requires the complete linked history.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_FAILED_RACK === '1' && process.env.TRACEFLOW_RUN07_RESUME_PREPARED_PAIR !== '1') {
    fail('RUN07_PAIR_UNSAFE','Failed rack recovery requires the prepared-pair history.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PREPARED_PAIR === '1' && process.env.TRACEFLOW_RUN07_RESUME_FAILED_SOURCE_ACTIVATION !== '1') {
    fail('RUN07_PAIR_UNSAFE', 'Prepared pair recovery requires the complete linked source history.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_FAILED_SOURCE_ACTIVATION === '1' && process.env.TRACEFLOW_RUN07_RESUME_SOURCE_ACTIVATION !== '1') {
    fail('RUN07_SOURCE_MIX_UNSAFE', 'Failed activation recovery requires the linked source activation history.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_SOURCE_ACTIVATION === '1' && process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX !== '1') {
    fail('RUN07_SOURCE_MIX_UNSAFE', 'Source activation recovery requires the persisted source history.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_SOURCE_ACTIVATION === '1' && process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX !== '1') {
    fail('RUN07_SOURCE_MIX_UNSAFE', 'Source activation recovery requires the persisted source chain.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX === '1' && (process.env.TRACEFLOW_RUN07_RECOVER_FAILED_MIX !== '1' ||
      process.env.TRACEFLOW_RUN07_RESUME_FULFILLED_ORDER !== '1')) {
    fail('RUN07_SOURCE_MIX_UNSAFE', 'Persisted source recovery requires the complete prior recovery chain.');
  }
  if (process.env.TRACEFLOW_RUN07_RECOVER_FAILED_MIX === '1' && process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_QR !== '1') {
    fail('RUN07_FAILED_MIX_UNSAFE', 'Failed MIX recovery requires the complete linked pre-MIX history.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_QR === '1' && process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_SCANNER !== '1') {
    fail('RUN07_PRE_MIX_RESUME_UNSAFE', 'QR recovery requires the preceding pre-MIX recoveries.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_SCANNER === '1' && process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_INPUT !== '1') {
    fail('RUN07_PRE_MIX_RESUME_UNSAFE', 'Scanner recovery requires both prior pre-MIX recoveries.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_INPUT === '1' && process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX !== '1') {
    fail('RUN07_PRE_MIX_RESUME_UNSAFE', 'The second pre-MIX recovery requires the first linked recovery.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX === '1' && process.env.TRACEFLOW_RUN07_RESUME_FULFILLED_ORDER !== '1') {
    fail('RUN07_PRE_MIX_RESUME_UNSAFE', 'Pre-MIX recovery requires the fulfilled-order proof.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_STARTED_ORDER === '1' || process.env.TRACEFLOW_RUN07_RESUME_FULFILLED_ORDER === '1') {
    return resumeStartedOrder(file, initialEvent, receiptContract);
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_VERIFIED_BATCHES === '1') return resumeVerifiedBatchPreparation(file, initialEvent, receiptContract);
  if (process.env.TRACEFLOW_RUN07_RECOVER_PRE_DISPATCH !== '1') return createProtectedJournal(file, initialEvent);
  const root = fs.realpathSync(STORE);
  function readJournal(candidate) {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, fs.realpathSync(candidate))) {
      fail('RUN07_PREP_RESUME_UNSAFE', 'Recovery journal is outside the protected store.');
    }
    const bytes = fs.readFileSync(candidate);
    return { bytes, events: bytes.toString('utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line)) };
  }
  const original = readJournal(file);
  const priorFile = file.replace(/\.journal\.jsonl$/, `.resume-${Number(initialEvent.shiftSessionId)}.journal.jsonl`);
  const prior = readJournal(priorFile);
  const { timestamp: priorTimestamp, resumedFromSha256, previousSupervisorUserId, previousShiftSessionId, ...priorIdentity } = prior.events[0] || {};
  const { timestamp: now, ...currentIdentity } = initialEvent;
  const armed = prior.events[1];
  const { assertRequest, readExactBatchProof } = require('./industrial-qr-batch-api.v1.cjs');
  const input = { runId: 'RUN-07', namespace: initialEvent.namespace, area: 'ALMACEN', quantity: 6, label: 'material inputs' };
  const payload = assertRequest(input);
  const key = HASH(`${input.runId}\n${input.namespace}\n${input.label}`).slice(0, 24);
  const qrPrior = readJournal(path.join(STORE, `run-07-qr-api.${key}.journal.jsonl`));
  const { timestamp: qrTimestamp, ...qrArmed } = qrPrior.events[0] || {};
  if (original.events.length !== 1 || original.events[0].event !== 'PREFLIGHT_VERIFIED' || prior.events.length !== 2 ||
      resumedFromSha256 !== HASH(original.bytes) || !Number.isFinite(Date.parse(priorTimestamp)) ||
      canonicalJson(priorIdentity) !== canonicalJson(currentIdentity) || qrPrior.events.length !== 1 ||
      canonicalJson(qrArmed) !== canonicalJson(armed) || armed?.event !== 'QR_BATCH_DISPATCH_ARMED' ||
      armed.runId !== input.runId || armed.namespace !== input.namespace || armed.area !== input.area || armed.quantity !== input.quantity ||
      Number(armed.actorId) !== Number(initialEvent.adminAlmUserId) || !(Number(armed.areaId) > 0) ||
      canonicalJson(armed.payload) !== canonicalJson(payload)) {
    fail('RUN07_PREP_RESUME_UNSAFE', 'Prior journals do not prove the exact linked pre-dispatch failure.');
  }
  for (const label of ['mix containers', 'PTI racks']) {
    const otherKey = HASH(`RUN-07\n${initialEvent.namespace}\n${label}`).slice(0, 24);
    if (fs.existsSync(path.join(STORE, `run-07-qr-api.${otherKey}.journal.jsonl`))) {
      fail('RUN07_PREP_RESUME_UNSAFE', 'Another RUN-07 QR journal prevents pre-dispatch recovery.');
    }
  }
  const proof = await readExactBatchProof({ notes: payload.notes, namespace: input.namespace, requireAbsent: true });
  const next = priorFile.replace(/\.journal\.jsonl$/, '.recovery-1.journal.jsonl');
  if (fs.existsSync(next)) fail('RUN07_PREP_RESUME_UNSAFE', 'A linked recovery attempt already exists.');
  return createProtectedJournal(next, { ...initialEvent, recoveredFromSha256: HASH(prior.bytes),
    qrJournalSha256: HASH(qrPrior.bytes), absenceProof: proof });
}

async function resumeStartedOrder(file, initialEvent, contract) {
  const refuse = () => fail('RUN07_STARTED_ORDER_RESUME_UNSAFE', 'Only the exact linked six-receipt, started, unscanned order may be resumed.');
  if (process.env.TRACEFLOW_RUN07_RESUME_VERIFIED_BATCHES !== '1' || process.env.TRACEFLOW_RUN07_RECOVER_COMMITTED_RECEIPT !== '1' ||
      process.env.TRACEFLOW_RUN07_RECOVER_FAILED_FOLIO !== '1' || !contract) refuse();
  const root = fs.realpathSync(STORE);
  function read(candidate) {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, fs.realpathSync(candidate))) refuse();
    const bytes = fs.readFileSync(candidate);
    return { bytes, events: bytes.toString('utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)) };
  }
  const original = read(file);
  const resumeFile = file.replace(/\.journal\.jsonl$/, `.resume-${Number(initialEvent.shiftSessionId)}.journal.jsonl`);
  const resume = read(resumeFile);
  const base = resumeFile.replace(/\.journal\.jsonl$/, '.recovery-1.journal.jsonl');
  const r1 = read(base);
  if (original.events.length !== 1 || resume.events.length !== 2 || r1.events.length !== 10 ||
      resume.events[0].resumedFromSha256 !== HASH(original.bytes) || r1.events[0].recoveredFromSha256 !== HASH(resume.bytes)) refuse();
  const paths = require('./run07-recovery-paths.v1.cjs').recoveryPaths(base);
  const files = [2,3,4,5,6].map(n => paths[n]);
  const chain = files.map(read);
  for (let i=0; i<chain.length; i++) {
    const header = chain[i].events[0];
    if (header.event !== 'PREFLIGHT_VERIFIED' || !Number.isFinite(Date.parse(header.timestamp)) ||
        header.resumedFromSha256 !== HASH(i ? chain[i-1].bytes : r1.bytes) ||
        canonicalJson(header.verifiedUnusedBatches) !== canonicalJson(chain[0].events[0].verifiedUnusedBatches)) refuse();
    const { timestamp, resumedFromSha256, verifiedUnusedBatches, receiptAbsenceProof, committedReceiptProof, ...identity } = header;
    const { timestamp: ignored, ...current } = initialEvent;
    if (canonicalJson(identity) !== canonicalJson(current)) refuse();
  }
  const six = chain[4], header = six.events[0];
  if (six.events.length !== 14 || !header.committedReceiptProof || !header.receiptAbsenceProof ||
      canonicalJson(header.receiptAbsenceProof) !== canonicalJson(chain[3].events[0].receiptAbsenceProof)) refuse();
  const ids = contract.materialIds.map(Number).sort((a,b) => a-b);
  const proofs = header.verifiedUnusedBatches;
  if (!Array.isArray(proofs) || proofs.length !== 3 || ids.length !== 6) refuse();
  const qrIdentities = [], batches = [];
  const { assertRequest, validateQrJournal, readExactBatchProof } = require('./industrial-qr-batch-api.v1.cjs');
  for (const [index, item] of [{ area:'ALMACEN', quantity:6, label:'material inputs' },
    { area:'EXTRUSION', quantity:2, label:'mix containers' }, { area:'EXTRUSION', quantity:2, label:'PTI racks' }].entries()) {
    const input = { ...item, runId:'RUN-07', namespace:initialEvent.namespace };
    const key = HASH(`${input.runId}\n${input.namespace}\n${input.label}`).slice(0,24);
    const qrFile = path.join(STORE, `run-07-qr-api.${key}.journal.jsonl`), first = read(qrFile);
    if (HASH(first.bytes) !== proofs[index].journalSha256) refuse();
    let qrEvents = first.events;
    if (index === 0) {
      const linked = read(`${qrFile}.recovery-1`);
      if (linked.events[0]?.event !== 'QR_BATCH_PRE_DISPATCH_RECOVERY_VERIFIED' || linked.events[0].previousHash !== HASH(first.bytes)) refuse();
      qrEvents = linked.events.slice(1);
    }
    const readback = validateQrJournal(qrEvents, input);
    if (!readback || qrEvents[0].actorId !== initialEvent.adminAlmUserId || Number(readback.batchId) !== Number(proofs[index].batchId)) refuse();
    const batch = await readExactBatchProof({ notes:assertRequest(input).notes, actorId:Number(qrEvents[0].actorId),
      areaId:Number(qrEvents[0].areaId), quantity:input.quantity, namespace:input.namespace, expectedNamespaceBatchCount:3 });
    const codes = batch.codes.map(q => q.qr_code).sort();
    if (Number(batch.id) !== Number(proofs[index].batchId) || canonicalJson(codes) !== canonicalJson(proofs[index].codes) ||
        canonicalJson(codes) !== canonicalJson(readback.codes.slice().sort()) || batch.assigned_area.code !== input.area) refuse();
    qrIdentities.push(...batch.codes.map(q => ({ id:Number(q.id), code:q.qr_code, batchId:Number(batch.id) })));
    batches.push({ batch, tokens:batch.codes.map(q => ({ id:q.id, code:q.qr_code })) });
  }
  const sortedQr = qrIdentities.slice(0,6).sort((a,b) => a.code.localeCompare(b.code));
  const receipts = [];
  for (const [index, id] of ids.entries()) {
    const verified = six.events[index ? index*2+1 : 1];
    const armed = index ? six.events[index*2] : null;
    const folio = require('./industrial-receipt-folio.v1.cjs').receiptFolio(initialEvent.namespace, 'RUN-07', index+1);
    const quantity = contract.quantities.get(id);
    if (verified?.event !== 'PERSISTED_READBACK_VERIFIED' || verified.operation !== 'RECEIPT' || Number(verified.materialId) !== id ||
        verified.qrCode !== sortedQr[index].code || verified.folio !== folio || Number(verified.quantity) !== Number(quantity) ||
        Number(verified.lotId) <= 0 || Number(verified.unitId) <= 0 || (index && (armed?.event !== 'UI_WRITE_DISPATCH_ARMED' ||
        armed.operation !== 'RECEIPT' || Number(armed.materialId) !== id || armed.qrCode !== sortedQr[index].code ||
        armed.folio !== folio || Number(armed.quantity) !== Number(quantity)))) refuse();
    receipts.push({ materialId:id, lotId:Number(verified.lotId), qrCode:verified.qrCode, quantity:Number(quantity), unitId:Number(verified.unitId), folio });
  }
  const create = six.events[12], start = six.events[13];
  if (create?.event !== 'ODC_CREATE_ARMED' || create.runId !== 'RUN-07' || canonicalJson(create.materialIds) !== canonicalJson(ids) ||
      start?.event !== 'ODC_START_ARMED' || !/^[a-f0-9-]{36}$/i.test(String(start.uuid))) refuse();
  if (process.env.TRACEFLOW_RUN07_RESUME_FULFILLED_ORDER === '1') {
    const seven = read(paths[7]), h = seven.events[0], started = h.startedOrderProof;
    const unsigned = { ...started }; delete unsigned.sha256;
    const { timestamp, resumedFromSha256, startedOrderProof, ...identity } = h;
    const { timestamp: ignored, ...current } = initialEvent;
    if (seven.events.length !== 9 || h.event !== 'PREFLIGHT_VERIFIED' || !Number.isFinite(Date.parse(timestamp)) ||
        resumedFromSha256 !== HASH(six.bytes) || canonicalJson(identity) !== canonicalJson(current) || !started ||
        started.sha256 !== HASH(JSON.stringify(unsigned)) || started.uuid !== start.uuid || started.items?.length !== 6 ||
        seven.events[1]?.event !== 'ODC_PREPARED_READBACK_VERIFIED' || seven.events[1].uuid !== start.uuid ||
        Number(seven.events[1].orderId) !== Number(started.orderId)) refuse();
    for (const [index, receipt] of receipts.entries()) {
      const scan = seven.events[index+2];
      if (scan?.event !== 'ODC_SCAN_ARMED' || scan.uuid !== start.uuid || Number(scan.lotId) !== receipt.lotId || scan.qr !== receipt.qrCode) refuse();
    }
    const completed = seven.events[8];
    if (completed?.event !== 'ODC_FULFILLED_VERIFIED' || completed.uuid !== start.uuid || !completed.childQrs) refuse();
    if (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX === '1') {
      const failed = read(paths[12]), persisted = read(paths[13]);
      const expectedArm = { event:'UI_WRITE_DISPATCH_ARMED', operation:'MIX', formulaId:Number(contract.sourceFormula.formulaId),
        formulaCode:contract.sourceFormula.formulaCode, containerQr:batches[1].tokens[0].code, inputCount:6,
        inputQrCodes:contract.sourceMaterialIds.map(id => completed.childQrs[id]) };
      const expected = { orderUuid:start.uuid, childQrs:completed.childQrs, formulaIds:contract.formulaIds,
        containerIds:batches[1].tokens.map(t=>Number(t.id)), formulaId:contract.sourceFormula.formulaId,
        formulaCode:contract.sourceFormula.formulaCode, ptiProductId:contract.sourceFormula.ptiProductId,
        actorId:initialEvent.supervisorUserId, approverId:contract.approverId };
      const history = require('./run07-persisted-mix-history.v1.cjs').validatePersistedMixHistory({ sevenBytes:seven.bytes,
        preMixJournals:[8,9,10,11].map(n=>read(paths[n])), failed, persisted, initialEvent, expectedArm, expected });
      if (process.env.TRACEFLOW_RUN07_RESUME_PREPARED_PAIR === '1') {
        const fourteen=read(paths[14]), fifteen=read(paths[15]), sixteen=read(paths[16]);
        const historical= fourteen.events[0]?.sourceMixProof;
        if (!historical || historical.instanceId!==initialEvent.target.instanceId || Number(historical.queueId)!==Number(history.mix.queueId) ||
            historical.containerQr!==batches[1].tokens[0].code || Number(historical.formulaId)!==Number(contract.sourceFormula.formulaId) ||
            canonicalJson(historical.approval)!==canonicalJson(history.mix.approval)) refuse();
        const target=require('./run07-prepared-pair-history.v1.cjs').validatePreparedPairHistory({fourteen,fifteen,sixteen,
          persistedBytes:persisted.bytes,initialEvent,sourceProof:historical,extruderId:contract.extruderId,sessionId:initialEvent.shiftSessionId,
          targetFormula:contract.targetFormula,targetContainer:batches[1].tokens[1],targetItems:contract.targetItems,
          childQrs:completed.childQrs,approverId:contract.approverId});
        let seventeen,eighteen,nineteen,recoveredRack,persistedIngress;
        if (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_RACK === '1') {
          seventeen=read(paths[17]); eighteen=read(paths[18]);
          recoveredRack=require('./run07-prepared-pair-history.v1.cjs').validatePersistedRackHistory({eighteen,seventeen,
            sixteenBytes:sixteen.bytes,initialEvent,rackQr:batches[2].tokens[0].code});
          if (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_INGRESS === '1') {
            nineteen=read(paths[19]);
            persistedIngress=require('./run07-prepared-pair-history.v1.cjs').validateIngressDispatchHistory({nineteen,eighteen,seventeen,
              sixteenBytes:sixteen.bytes,initialEvent,firstQr:batches[2].tokens[0].code,secondQr:batches[2].tokens[1].code,
              sourceFormula:contract.sourceFormula});
            if (contract.rackCandidates.length!==2 || !persistedIngress.racks.every(r=>contract.rackCandidates.some(c=>Number(c.id)===r.id && c.qr_code===r.qrCode))) refuse();
          } else if (contract.rackCandidates.length!==1 || Number(contract.rackCandidates[0].id)!==recoveredRack.id ||
              contract.rackCandidates[0].qr_code!==recoveredRack.qrCode) refuse();
        }
        const proven=await require('./run07-prepared-pair-proof.v1.cjs').provePreparedPair({namespace:initialEvent.namespace,
          receipts,childQrs:completed.childQrs,sourceItems:contract.sourceItems,targetItems:contract.targetItems,
          sourceFormula:contract.sourceFormula,targetFormula:contract.targetFormula,container:batches[1].tokens[0],
          targetContainer:batches[1].tokens[1],sourceProof:historical,targetQueueId:target.queueId,targetApproval:target.approval,
          actorId:initialEvent.supervisorUserId,areaId:contract.areaId,extruderId:contract.extruderId,sessionId:initialEvent.shiftSessionId,
          orderId:history.historical.orderId,orderUuid:start.uuid,rackCodes:batches[2].tokens.map(t=>t.code),rackBatchId:batches[2].batch.id,recoveredRack,persistedIngress});
        const pair=persistedIngress ? proven.pair : proven;
        const ingressProof=persistedIngress ? proven.ingressProof : null;
        if (Number(pair.activationEventId)!==target.activationEventId || !require('./run07-resume-stock.v1.cjs').matchesProvenPairStock(contract.stockLots,pair)) refuse();
        if (READ_ONLY) {
          if (!persistedIngress || !nineteen) fail('RUN07_READONLY_GATE','Persisted ingress proof is required.');
          const existing=read(paths[20]);
          readOnlyGate.assertExistingIngressJournal({journal:existing,previousBytesHash:HASH(nineteen.bytes),
            initialEvent,pair,ingress:ingressProof});
          const noop=()=>{};
          Object.assign(noop,{recoveredReceipts:receipts,recoveredBatches:batches,recoveredChildQrs:completed.childQrs,
            recoveredPreparedPair:pair,recoveredRack,recoveredIngress:ingressProof});
          return noop;
        }
        let next=paths[17],previous=sixteen.bytes;
        if (recoveredRack) {
          if (canonicalJson(seventeen.events[0].preparedPairProof)!==canonicalJson(pair)) refuse();
          next=persistedIngress ? paths[20] : paths[19]; previous=persistedIngress ? nineteen.bytes : eighteen.bytes;
        } else if (process.env.TRACEFLOW_RUN07_RESUME_FAILED_RACK === '1') {
          const seventeen=read(paths[17]);
          require('./run07-prepared-pair-history.v1.cjs').validateFailedRackHistory({seventeen,previousBytes:sixteen.bytes,
            initialEvent,freshProof:pair,rackQr:batches[2].tokens[0].code});
          next=paths[18]; previous=seventeen.bytes;
        }
        if (fs.existsSync(next)) refuse();
        const append=createProtectedJournal(next,{...initialEvent,resumedFromSha256:HASH(previous),preparedPairProof:pair,...(ingressProof ? {ingressProof} : {})});
        append.recoveredReceipts=receipts; append.recoveredBatches=batches; append.recoveredChildQrs=completed.childQrs;
        append.recoveredPreparedPair=pair;
        append.recoveredRack=recoveredRack;
        append.recoveredIngress=ingressProof;
        append({event:'PREPARED_PAIR_READBACK_VERIFIED',sourceQueueId:pair.sourceQueueId,targetQueueId:pair.targetQueueId,
          activationEventId:pair.activationEventId});
        return append;
      }
      const proof = await require('./run07-source-mix-proof.v1.cjs').proveSourceMix({ namespace:initialEvent.namespace,
        receipts, childQrs:completed.childQrs, sourceItems:contract.sourceItems, sourceFormula:contract.sourceFormula,
        targetFormulaId:contract.formulaIds[1], container:batches[1].tokens[0], targetContainer:batches[1].tokens[1],
        queueId:history.mix.queueId, approval:history.mix.approval, actorId:initialEvent.supervisorUserId, areaId:contract.areaId,
        warehouseAreaId:contract.warehouseAreaId, extruderId:contract.extruderId, sessionId:initialEvent.shiftSessionId,
        orderId:history.historical.orderId, orderUuid:start.uuid });
      if (!require('./run07-resume-stock.v1.cjs').matchesProvenSourceMix(contract.stockLots,proof)) refuse();
      let next=paths[14], previous=persisted.bytes;
      if (process.env.TRACEFLOW_RUN07_RESUME_SOURCE_ACTIVATION === '1') {
        const fourteen=read(paths[14]);
        const activationHistory=require('./run07-source-activation-history.v1.cjs');
        activationHistory.validateSourceActivationHistory({ journal:fourteen,
          previousBytes:persisted.bytes, initialEvent, freshProof:proof });
        next=paths[15]; previous=fourteen.bytes;
        if (process.env.TRACEFLOW_RUN07_RESUME_FAILED_SOURCE_ACTIVATION === '1') {
          const fifteen=read(paths[15]);
          activationHistory.validateFailedSourceActivation({ journal:fifteen, previousBytes:fourteen.bytes, initialEvent,
            freshProof:proof, extruderId:contract.extruderId, sessionId:initialEvent.shiftSessionId });
          next=paths[16]; previous=fifteen.bytes;
        }
      }
      if (fs.existsSync(next)) refuse();
      const append = createProtectedJournal(next, { ...initialEvent, resumedFromSha256:HASH(previous), sourceMixProof:proof });
      append.recoveredReceipts=receipts; append.recoveredBatches=batches; append.recoveredChildQrs=completed.childQrs;
      append.recoveredSourceMix=proof;
      append({ event:'SOURCE_MIX_PERSISTED_READBACK_VERIFIED', queueId:proof.queueId, preparationId:proof.preparationId, containerQr:proof.containerQr });
      return append;
    }
    const proof = await require('./run07-fulfilled-order-proof.v1.cjs').proveFulfilledOrder({ namespace:initialEvent.namespace, receipts,
      qrIdentities, priorEventIds:header.receiptAbsenceProof.qrEventIds, actorId:initialEvent.adminAlmUserId,
      requesterId:initialEvent.supervisorUserId, areaId:contract.areaId, warehouseAreaId:contract.warehouseAreaId,
      locationId:contract.locationId, orderUuid:start.uuid, startedProof:started, childQrs:completed.childQrs });
    if (canonicalJson(proof.childQrs) !== canonicalJson(completed.childQrs)) refuse();
    let next = paths[8], parentBytes = seven.bytes;
    if (process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX === '1') {
      const last = process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_QR === '1' ? 11 :
        process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_SCANNER === '1' ? 10 :
        process.env.TRACEFLOW_RUN07_RESUME_PRE_MIX_INPUT === '1' ? 9 : 8;
      const journals = Array.from({ length:last-7 }, (_,i) => read(paths[i+8]));
      parentBytes = require('./run07-pre-mix-history.v1.cjs').validatePreMixChain({ previousBytes:seven.bytes, journals, initialEvent, proof });
      next = paths[last+1];
      if (process.env.TRACEFLOW_RUN07_RECOVER_FAILED_MIX === '1') {
        const failed = read(paths[12]);
        const expectedArm = { event:'UI_WRITE_DISPATCH_ARMED', operation:'MIX', formulaId:Number(contract.sourceFormulaId),
          formulaCode:contract.sourceFormulaCode, containerQr:batches[1].tokens[0].code, inputCount:6,
          inputQrCodes:contract.sourceMaterialIds.map(id => proof.childQrs[id]) };
        require('./run07-pre-mix-history.v1.cjs').validateFailedMixHistory({ previousBytes:parentBytes, journal:failed, initialEvent, proof, expectedArm });
        const absence = await require('./run07-failed-mix-absence.v1.cjs').proveNoMix({ namespace:initialEvent.namespace,
          formulaIds:contract.formulaIds, containers:batches[1].tokens, receipts, childQrIds:started.items.map(i=>i.childQrId) });
        parentBytes = failed.bytes; next = paths[13];
        if (fs.existsSync(next)) refuse();
        const append = createProtectedJournal(next, { ...initialEvent, resumedFromSha256:HASH(parentBytes), fulfilledOrderProof:proof,
          failedMixAbsenceProof:absence });
        append.recoveredReceipts = receipts; append.recoveredBatches = batches; append.recoveredChildQrs = proof.childQrs;
        append({ event:'ODC_FULFILLED_READBACK_VERIFIED', uuid:start.uuid, orderId:proof.orderId });
        return append;
      }
    }
    if (fs.existsSync(next)) refuse();
    const append = createProtectedJournal(next, { ...initialEvent, resumedFromSha256:HASH(parentBytes), fulfilledOrderProof:proof });
    append.recoveredReceipts = receipts; append.recoveredBatches = batches; append.recoveredChildQrs = proof.childQrs;
    append({ event:'ODC_FULFILLED_READBACK_VERIFIED', uuid:start.uuid, orderId:proof.orderId });
    return append;
  }
  const proof = await require('./run07-started-order-proof.v1.cjs').proveStartedOrder({ namespace:initialEvent.namespace, receipts,
    qrIdentities, priorEventIds:header.receiptAbsenceProof.qrEventIds, actorId:initialEvent.adminAlmUserId,
    requesterId:initialEvent.supervisorUserId, areaId:contract.areaId, locationId:contract.locationId, orderUuid:start.uuid });
  const next = paths[7];
  if (fs.existsSync(next)) refuse();
  const append = createProtectedJournal(next, { ...initialEvent, resumedFromSha256:HASH(six.bytes), startedOrderProof:proof });
  append.recoveredReceipts = receipts;
  append.recoveredBatches = batches;
  append.recoveredOrder = proof;
  append({ event:'ODC_PREPARED_READBACK_VERIFIED', uuid:start.uuid, orderId:proof.orderId });
  return append;
}

async function resumeVerifiedBatchPreparation(file, initialEvent, receiptContract) {
  const root = fs.realpathSync(STORE);
  const { assertRequest, validateQrJournal, readExactBatchProof } = require('./industrial-qr-batch-api.v1.cjs');
  const refuse = () => fail('RUN07_VERIFIED_BATCH_RESUME_UNSAFE', 'RUN-07 requires exactly three verified unused batches and no receipt dispatch.');
  function read(candidate) {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, fs.realpathSync(candidate))) refuse();
    const bytes = fs.readFileSync(candidate);
    return { bytes, events: bytes.toString('utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line)) };
  }
  const original = read(file);
  const resumeFile = file.replace(/\.journal\.jsonl$/, `.resume-${Number(initialEvent.shiftSessionId)}.journal.jsonl`);
  const resume = read(resumeFile);
  const priorFile = file.replace(/\.journal\.jsonl$/, `.resume-${Number(initialEvent.shiftSessionId)}.recovery-1.journal.jsonl`);
  const prior = read(priorFile);
  const { timestamp, recoveredFromSha256, qrJournalSha256, absenceProof, ...identity } = prior.events[0] || {};
  const { timestamp: currentTimestamp, ...currentIdentity } = initialEvent;
  const { timestamp: resumeTime, resumedFromSha256: originalHash, previousSupervisorUserId, previousShiftSessionId, ...resumeIdentity } = resume.events[0] || {};
  const { timestamp: originalTime, ...originalIdentity } = original.events[0] || {};
  const comparableResume = { ...resumeIdentity };
  const comparableOriginal = { ...originalIdentity };
  if (process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16') {
    delete comparableResume.supervisorUserId; delete comparableResume.shiftSessionId;
    delete comparableOriginal.supervisorUserId; delete comparableOriginal.shiftSessionId;
  }
  if (original.events.length !== 1 || original.events[0].event !== 'PREFLIGHT_VERIFIED' || resume.events.length !== 2 ||
      originalHash !== HASH(original.bytes) || !Number.isFinite(Date.parse(resumeTime)) || !Number.isFinite(Date.parse(originalTime)) ||
      canonicalJson(comparableResume) !== canonicalJson(comparableOriginal) || recoveredFromSha256 !== HASH(resume.bytes) || prior.events.length !== 10 ||
      prior.events[0].event !== 'PREFLIGHT_VERIFIED' || !Number.isFinite(Date.parse(timestamp)) ||
      canonicalJson(identity) !== canonicalJson(currentIdentity)) refuse();
  const proofs = [];
  const qrIdentities = [];
  const recoverCommitted = process.env.TRACEFLOW_RUN07_RECOVER_COMMITTED_RECEIPT === '1';
  let materialBatchProof;
  for (const [index, item] of [
    { area: 'ALMACEN', quantity: 6, label: 'material inputs' },
    { area: 'EXTRUSION', quantity: 2, label: 'mix containers' },
    { area: 'EXTRUSION', quantity: 2, label: 'PTI racks' },
  ].entries()) {
    const input = { ...item, runId: 'RUN-07', namespace: initialEvent.namespace };
    const key = HASH(`${input.runId}\n${input.namespace}\n${input.label}`).slice(0, 24);
    const qrFile = path.join(STORE, `run-07-qr-api.${key}.journal.jsonl`);
    const qrOriginal = read(qrFile);
    let qrEvents = qrOriginal.events;
    if (index === 0) {
      const linked = read(`${qrFile}.recovery-1`);
      if (qrEvents.length !== 1 || linked.events[0]?.event !== 'QR_BATCH_PRE_DISPATCH_RECOVERY_VERIFIED' ||
          linked.events[0].previousHash !== HASH(qrOriginal.bytes) || qrJournalSha256 !== HASH(qrOriginal.bytes) ||
          canonicalJson(resume.events[1]) !== canonicalJson((({ timestamp: ignored, ...e }) => e)(qrOriginal.events[0]))) refuse();
      qrEvents = linked.events.slice(1);
    }
    const readback = validateQrJournal(qrEvents, input);
    const mainEvents = prior.events.slice(1 + index * 3, 4 + index * 3);
    if (!readback || mainEvents.length !== 3 || qrEvents.length !== 3 ||
        mainEvents.some((event, i) => { const { timestamp: ignored, ...expected } = qrEvents[i]; return canonicalJson(event) !== canonicalJson(expected); }) ||
        qrEvents[0].actorId !== initialEvent.adminAlmUserId) refuse();
    const proof = await readExactBatchProof({ notes: assertRequest(input).notes, actorId: Number(qrEvents[0].actorId),
      areaId: Number(qrEvents[0].areaId), quantity: input.quantity, namespace: input.namespace, requireUnused: !(recoverCommitted && index === 0), expectedNamespaceBatchCount: 3 });
    if (index === 0) {
      if (proof.codes.some(q => q.is_active !== true || Number(q.assigned_area?.id) !== Number(qrEvents[0].areaId))) refuse();
      materialBatchProof = proof;
    }
    const codes = proof.codes.map((row) => row.qr_code).sort();
    qrIdentities.push(...proof.codes.map((row) => ({ id: Number(row.id), code: row.qr_code, batchId: Number(proof.id), batchCode: proof.batch_code })));
    if (Number(proof.id) !== Number(readback.batchId) || canonicalJson(codes) !== canonicalJson(readback.codes.slice().sort()) ||
        proof.assigned_area.code !== input.area) refuse();
    proofs.push({ batchId: proof.id, codes, journalSha256: HASH(qrOriginal.bytes) });
  }
  const recoveryPaths = require('./run07-recovery-paths.v1.cjs').recoveryPaths(priorFile);
  const recovery2 = recoveryPaths[2];
  if (fs.existsSync(recovery2)) {
    const previous = read(recovery2);
    const { timestamp: previousTimestamp, resumedFromSha256: previousHash, verifiedUnusedBatches, ...previousIdentity } = previous.events[0] || {};
    if (previous.events.length !== 1 || previous.events[0].event !== 'PREFLIGHT_VERIFIED' || !Number.isFinite(Date.parse(previousTimestamp)) ||
        previousHash !== HASH(prior.bytes) || canonicalJson(previousIdentity) !== canonicalJson(currentIdentity) ||
        canonicalJson(verifiedUnusedBatches) !== canonicalJson(proofs)) refuse();
    const recovery3 = recoveryPaths[3];
    if (fs.existsSync(recovery3)) {
      if (process.env.TRACEFLOW_RUN07_RECOVER_FAILED_RECEIPT !== '1' || !receiptContract) refuse();
      const failed = read(recovery3);
      const { timestamp: failedTime, resumedFromSha256: failedParent, verifiedUnusedBatches: failedProofs, ...failedIdentity } = failed.events[0] || {};
      const armed = failed.events[1];
      const firstMaterialId = Math.min(...receiptContract.materialIds.map(Number));
      const firstQr = proofs[0].codes[0];
      const folio = `${initialEvent.namespace}-TEST_ONLY-RECEIPT-01`;
      if (failed.events.length !== 2 || !Number.isFinite(Date.parse(failedTime)) || failedParent !== HASH(previous.bytes) ||
          canonicalJson(failedIdentity) !== canonicalJson(currentIdentity) || canonicalJson(failedProofs) !== canonicalJson(proofs) ||
          armed?.event !== 'UI_WRITE_DISPATCH_ARMED' || armed.operation !== 'RECEIPT' || Number(armed.materialId) !== firstMaterialId ||
          armed.qrCode !== firstQr || armed.folio !== folio || Number(armed.quantity) !== Number(receiptContract.quantities.get(firstMaterialId))) refuse();
      const recovery4 = recoveryPaths[4];
      if (recoverCommitted) {
        if (process.env.TRACEFLOW_RUN07_RECOVER_FAILED_FOLIO !== '1') refuse();
        const failedFolio = read(recovery4);
        const { timestamp: ft, resumedFromSha256: fh, verifiedUnusedBatches: fp, receiptAbsenceProof: absence, ...fi } = failedFolio.events[0] || {};
        const recovery5 = recoveryPaths[5];
        const committed = read(recovery5);
        const { timestamp: ct, resumedFromSha256: ch, verifiedUnusedBatches: cp, receiptAbsenceProof: ca, ...ci } = committed.events[0] || {};
        const caUnsigned = { ...absence }; delete caUnsigned.sha256;
        const caHash = HASH(JSON.stringify(caUnsigned));
        const expectedArm = { ...armed, folio: require('./industrial-receipt-folio.v1.cjs').receiptFolio(initialEvent.namespace, 'RUN-07', 1) };
        if (failedFolio.events.length !== 2 || !Number.isFinite(Date.parse(ft)) || fh !== HASH(failed.bytes) ||
            canonicalJson(fi) !== canonicalJson(currentIdentity) || canonicalJson(fp) !== canonicalJson(proofs) ||
            canonicalJson(failedFolio.events[1]) !== canonicalJson(armed) || !absence || absence.sha256 !== caHash ||
            absence.namespace !== initialEvent.namespace || absence.folio !== folio || absence.instanceId !== initialEvent.target.instanceId ||
            !absence.counts || !Object.values(absence.counts).every(n => Number(n) === 0) ||
            committed.events.length !== 2 || !Number.isFinite(Date.parse(ct)) || ch !== HASH(failedFolio.bytes) ||
            canonicalJson(ci) !== canonicalJson(currentIdentity) || canonicalJson(cp) !== canonicalJson(proofs) ||
            canonicalJson(ca) !== canonicalJson(absence) || canonicalJson(committed.events[1]) !== canonicalJson(expectedArm)) refuse();
        const firstMaterialId = Math.min(...receiptContract.materialIds.map(Number));
        const receiptProof = await require('./run07-committed-receipt-proof.v1.cjs').proveCommittedReceipt({ namespace: initialEvent.namespace,
          materialIds: receiptContract.materialIds, qrIdentities, quantity: receiptContract.quantities.get(firstMaterialId),
          locationId: receiptContract.locationId, actorId: initialEvent.adminAlmUserId, priorEventIds: absence.qrEventIds });
        const recovery6 = recoveryPaths[6];
        if (fs.existsSync(recovery6)) refuse();
        const append = createProtectedJournal(recovery6, { ...initialEvent, resumedFromSha256: HASH(committed.bytes),
          verifiedUnusedBatches: proofs, receiptAbsenceProof: absence, committedReceiptProof: receiptProof });
        append.recoveredReceipt = receiptProof;
        append.recoveredMaterialBatch = { batch: materialBatchProof, tokens: materialBatchProof.codes.map(q => ({ id: q.id, code: q.qr_code })) };
        append({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RECEIPT', materialId: receiptProof.materialId,
          lotId: receiptProof.lotId, qrCode: receiptProof.qrCode, quantity: receiptProof.quantity, unitId: receiptProof.unitId, folio: receiptProof.folio });
        return append;
      }
      const absence = await require('./run07-receipt-recovery-proof.v1.cjs').proveReceiptAbsent({ namespace: initialEvent.namespace,
        materialIds: receiptContract.materialIds, qrIdentities, folio });
      if (fs.existsSync(recovery4)) {
        if (process.env.TRACEFLOW_RUN07_RECOVER_FAILED_FOLIO !== '1') refuse();
        const failedFolio = read(recovery4);
        const { timestamp: folioTime, resumedFromSha256: folioParent, verifiedUnusedBatches: folioProofs,
          receiptAbsenceProof: folioAbsence, ...folioIdentity } = failedFolio.events[0] || {};
        if (failedFolio.events.length !== 2 || !Number.isFinite(Date.parse(folioTime)) || folioParent !== HASH(failed.bytes) ||
            canonicalJson(folioIdentity) !== canonicalJson(currentIdentity) || canonicalJson(folioProofs) !== canonicalJson(proofs) ||
            canonicalJson(folioAbsence) !== canonicalJson(absence) || canonicalJson(failedFolio.events[1]) !== canonicalJson(armed)) refuse();
        const recovery5 = recoveryPaths[5];
        if (fs.existsSync(recovery5)) refuse();
        return createProtectedJournal(recovery5, { ...initialEvent, resumedFromSha256: HASH(failedFolio.bytes),
          verifiedUnusedBatches: proofs, receiptAbsenceProof: absence });
      }
      return createProtectedJournal(recovery4, { ...initialEvent, resumedFromSha256: HASH(failed.bytes),
        verifiedUnusedBatches: proofs, receiptAbsenceProof: absence });
    }
    return createProtectedJournal(recovery3, { ...initialEvent, resumedFromSha256: HASH(previous.bytes), verifiedUnusedBatches: proofs });
  }
  return createProtectedJournal(recovery2, { ...initialEvent, resumedFromSha256: HASH(prior.bytes), verifiedUnusedBatches: proofs });
}

async function loginVisible(page, account, expectedRole, expectedArea) {
  await page.goto(`${UI}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === API && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginResponse;
  if (response.status() !== 200) fail('RUN07_LOGIN_FAILED', `Protected ${expectedRole} login returned HTTP ${response.status()}; credentials were not exposed.`);
  const body = responseData(await response.json().catch(() => null));
  const user = body?.user || body?.data?.user;
  if (!user || roleCode(user.role?.code || user.role?.name || user.role) !== expectedRole || areaCode(user.area?.code || user.role?.area?.code) !== expectedArea) {
    fail('RUN07_LOGIN_IDENTITY_MISMATCH', `Visible login did not confirm the protected ${expectedRole}/${expectedArea} actor.`);
  }
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  return user;
}

async function apiGet(page, pathname) {
  const url = new URL(pathname, API);
  if (url.origin !== API || !url.pathname.startsWith('/api/')) fail('RUN07_GET_SCOPE_INVALID', 'RUN-07 readback GET escaped the authorized loopback API.');
  const result = await page.evaluate(async (targetUrl) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(targetUrl, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, url.toString());
  if (result.status !== 200 || result.body?.success === false) {
    fail('RUN07_READBACK_HTTP_FAILED', `Authenticated GET ${url.pathname} failed with HTTP ${result.status}.`);
  }
  return url.pathname.startsWith('/api/traceability/scan/') ? result.body?.message : responseData(result.body);
}

function assertAuthMe(current, expectedRole, expectedArea, permissionsAll) {
  const role = roleCode(current?.role?.code || current?.role?.name || current?.role);
  const area = areaCode(current?.area?.code || current?.role?.area?.code);
  const permissions = Array.isArray(current?.permissions) ? current.permissions.map((value) => String(value).toLowerCase()) : [];
  const missing = permissionsAll.filter((permission) => !permissions.includes(permission.toLowerCase()));
  if (role !== expectedRole || area !== expectedArea || !Number(current?.id) || !Number(current?.area?.id) || missing.length) {
    fail('RUN07_EFFECTIVE_PERMISSION_MISSING', `Live /api/auth/me did not prove ${expectedRole}/${expectedArea} and the required effective permissions (${missing.join(', ') || 'identity'}).`);
  }
  return Object.freeze({ userId: Number(current.id), areaId: Number(current.area.id), role, area, permissions });
}

async function performUiWrite(page, { pathname, action, validatePayload, validateRequest, label } = {}) {
  if (READ_ONLY) fail('RUN07_READONLY_WRITE_BLOCKED','Read-only recovery cannot dispatch UI writes.');
  const expected = new URL(pathname, API);
  if (expected.origin !== API || !expected.pathname.startsWith('/api/')) fail('RUN07_UI_WRITE_SCOPE_INVALID', 'Every RUN-07 mutation must remain on the authorized loopback API.');
  let dispatchCount = 0;
  let observedPayload = null;
  let gateError = null;
  const routePattern = `**${expected.pathname}`;
  const routeGate = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== API || url.pathname !== expected.pathname || request.method() !== 'POST') return route.continue();
    dispatchCount += 1;
    try {
      observedPayload = request.postDataJSON();
      validatePayload?.(observedPayload);
      validateRequest?.(request, observedPayload);
      return route.continue();
    } catch (error) {
      gateError = error;
      return route.abort();
    }
  };
  await page.route(routePattern, routeGate);
  try {
    const responsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === API && url.pathname === expected.pathname && response.request().method() === 'POST';
    }, { timeout: 30000 });
    await action();
    let response;
    try { response = await responsePromise; }
    catch (error) {
      if (gateError) throw gateError;
      throw new Error(`Visible ${label || 'RUN-07'} POST outcome is unknown; it was not retried (${expected.pathname}).`);
    }
    if (dispatchCount !== 1) fail('RUN07_UI_WRITE_COUNT_INVALID', `Visible ${label || 'RUN-07'} expected one POST but observed ${dispatchCount}.`);
    if (!response.ok()) fail('RUN07_UI_WRITE_REJECTED', `Visible ${label || 'RUN-07'} POST returned HTTP ${response.status()}; no retry was attempted.`);
    const body = responseData(await response.json().catch(() => null));
    return Object.freeze({ status: response.status(), payload: observedPayload, body, response });
  } finally {
    await page.unroute(routePattern, routeGate).catch(() => {});
  }
}

async function authorizeMixThroughVisibleUi(page, { approver, actorUserId } = {}) {
  if (READ_ONLY) fail('RUN07_READONLY_WRITE_BLOCKED','Read-only recovery cannot authorize a mix.');
  assertSeparateApprover(approver, actorUserId);
  const expected = new URL('/api/auth/authorize-extrusion-mix', API);
  let dispatchCount = 0;
  let approverIdentity = null;
  let gateError = null;
  const routePattern = `**${expected.pathname}`;
  const gate = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== API || url.pathname !== expected.pathname || request.method() !== 'POST') return route.continue();
    dispatchCount += 1;
    try {
      const payload = request.postDataJSON();
      if (dispatchCount !== 1 || String(payload?.identifier || '').trim() !== String(approver.username) ||
          String(payload?.password || '') !== String(approver.password) || !Number(actorUserId)) {
        fail('RUN07_TEMP_APPROVAL_REQUEST_MISMATCH', 'The visible Admin/Superadmin approval POST did not use the single protected approver account for this distinct supervisor actor.');
      }
      return route.continue();
    } catch (error) {
      gateError = error;
      return route.abort();
    }
  };
  await page.route(routePattern, gate);
  try {
    const responsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === API && url.pathname === expected.pathname && response.request().method() === 'POST';
    }, { timeout: 60000 });
    await page.getByRole('button', { name: 'Autorizar y preparar mezcla', exact: true }).click();
    let response;
    try { response = await responsePromise; }
    catch (error) {
      if (gateError) throw gateError;
      throw new Error('Visible temporary Admin/Superadmin approval outcome is unknown; it was not retried.');
    }
    if (dispatchCount !== 1 || response.status() !== 200) {
      fail('RUN07_TEMP_APPROVAL_REJECTED', `The genuine temporary approval route returned HTTP ${response.status()} after ${dispatchCount} dispatch(es); no retry was attempted.`);
    }
    const approval = responseData(await response.json().catch(() => null));
    const role = roleCode(approval?.approver?.role);
    if (!approval?.token || !['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(role)) {
      fail('RUN07_TEMP_APPROVAL_IDENTITY_INVALID', 'The temporary approval endpoint did not confirm an authorized global Admin/Superadmin identity.');
    }
    approverIdentity = Object.freeze({ role, name: String(approval.approver?.name || '') });
    return approverIdentity;
  } finally {
    await page.unroute(routePattern, gate).catch(() => {});
  }
}

function tokenCode(token) { return String(token?.industrialCode || token?.qr_code || token?.qrCode || '').trim(); }

async function readBatchAndTokens(page, batchId, namespace, areaCode, expectedCount) {
  const batch = await apiGet(page, `/api/qr/batches/${encodeURIComponent(batchId)}`);
  if (Number(batch?.id) !== Number(batchId) || !String(batch?.notes || '').includes(namespace) ||
      !String(batch.notes).includes('TEST_ONLY') || normalized(batch?.assigned_area?.code) !== areaCode) {
    fail('RUN07_QR_BATCH_READBACK_MISMATCH', 'Generated QR batch does not match its exact run namespace, TEST_ONLY marker, and assigned area.');
  }
  const tokens = records(batch.tokens || batch.codes || []);
  if (tokens.length !== expectedCount) fail('RUN07_QR_BATCH_COUNT_MISMATCH', `RUN-07 QR batch expected ${expectedCount} persisted identities but read back ${tokens.length}.`);
  const values = [];
  for (const token of tokens) {
    const code = tokenCode(token);
    if (!code || values.some((row) => normalized(row.code) === normalized(code))) fail('RUN07_QR_IDENTITY_INVALID', 'Generated QR batch contains a missing or duplicate QR identity.');
    const lookup = await apiGet(page, `/api/qr/lookup/${encodeURIComponent(code)}`);
    const qr = lookup?.qr || lookup;
    if (Number(qr?.batch_id || qr?.batch?.id) !== Number(batchId) || normalized(qr?.qr_code) !== normalized(code) ||
        qr?.is_active !== true || !['UNASSIGNED', 'ASSIGNED', 'ACTIVE', 'GENERATED'].includes(normalized(qr?.status)) ||
        normalized(qr?.assigned_area?.code) !== areaCode) {
      fail('RUN07_QR_READBACK_MISMATCH', 'Generated QR readback differs from its exact active TEST_ONLY batch and area.');
    }
    values.push(Object.freeze({ id: Number(token.id || token.qrCodeId || qr.id), code, lookup: qr }));
  }
  return Object.freeze({ batch, tokens: Object.freeze(values) });
}

async function createQrBatchThroughUi(page, { area, quantity, namespace, label, journal, qrReadPage } = {}) {
  await page.goto(`${UI}/identity/generate`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Generar Nuevo Lote/ }).click();
  await expect(page.getByRole('heading', { name: 'Generar Nuevo Lote' })).toBeVisible();
  await page.locator('select').first().selectOption(area === 'ALMACEN' ? 'ALM' : 'EXT');
  await page.getByPlaceholder('Ej. 100').fill(String(quantity));
  await page.locator('#generate-batch-notes').fill(`[${namespace}] TEST_ONLY RUN-07 ${label}`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'QR_BATCH', area, quantity, notesMarker: namespace });
  const result = await performUiWrite(page, {
    pathname: '/api/qr/batches', label: `${label} QR batch`,
    validatePayload: (payload) => {
      if (Number(payload?.quantity) !== quantity || normalized(payload?.area_code) !== area ||
          !String(payload?.notes || '').includes(namespace) || !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_QR_BATCH_REQUEST_MISMATCH', `QR UI did not submit the exact ${quantity}-code ${area} TEST_ONLY fixture.`);
      }
    },
    action: () => page.getByRole('button', { name: 'Generar Lote', exact: true }).click(),
  });
  const batch = result.body?.batch || result.body;
  if (!Number(batch?.id)) fail('RUN07_QR_BATCH_RESPONSE_MISSING', 'Visible QR generation did not return its persisted batch ID.');
  const readback = await readBatchAndTokens(qrReadPage, batch.id, namespace, area, quantity);
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'QR_BATCH', area, batchId: Number(batch.id),
    batchCode: String(readback.batch.batch_code), qrCount: readback.tokens.length, qrCodes: readback.tokens.map((row) => row.code) });
  return readback;
}

function findExact(rows, predicate, code, message) {
  const matches = (Array.isArray(rows) ? rows : []).filter(predicate);
  if (matches.length !== 1) fail(code, message);
  return matches[0];
}

function buildRecipe(detail, scenarioFormula, materialIds) {
  if (Number(detail?.id) !== Number(scenarioFormula.formulaId) || detail?.code !== scenarioFormula.formulaCode ||
      detail?.is_active !== true || Number(detail?.batch_size_kg) !== 250 || !Array.isArray(detail?.items) || detail.items.length !== 6) {
    fail('RUN07_FORMULA_DETAIL_MISMATCH', `Live formula detail differs from the sealed RUN-07 formula ${scenarioFormula.formulaCode}.`);
  }
  const allowedMaterialIds = new Set(materialIds.map(Number));
  const items = detail.items.map((item) => {
    const materialId = Number(item.material_id || item.material?.id);
    const quantity = Number(item.required_quantity);
    const eligibleIds = (item.allowed_material_ids || [materialId]).map(Number);
    if (!allowedMaterialIds.has(materialId) || eligibleIds.length !== 1 || eligibleIds[0] !== materialId ||
        !Number.isFinite(quantity) || quantity <= 0 || normalized(item.unit || item.ingredient_unit || 'KG') !== 'KG') {
      fail('RUN07_FORMULA_INGREDIENT_CONTRACT_INVALID', 'RUN-07 recipes must use only the six sealed dedicated TEST_ONLY materials in KG with backend-reported required quantities.');
    }
    return Object.freeze({ ingredientId: Number(item.id), materialId, quantity: roundKg(quantity), item });
  });
  if (new Set(items.map((item) => item.materialId)).size !== 6 || Math.abs(items.reduce((sum, item) => sum + item.quantity, 0) - 250) > 0.005) {
    fail('RUN07_FORMULA_MASS_BALANCE_INVALID', 'Each sealed RUN-07 formula must contain six distinct ingredients totaling exactly 250 kg according to the application readback.');
  }
  return Object.freeze({ detail, items: Object.freeze(items) });
}

function mapReceiptQuantities(sourceRecipe, targetRecipe) {
  const totals = new Map();
  for (const row of [...sourceRecipe.items, ...targetRecipe.items]) {
    totals.set(row.materialId, roundKg((totals.get(row.materialId) || 0) + row.quantity));
  }
  if (totals.size !== 6 || [...totals.values()].some((amount) => !(amount > 0))) {
    fail('RUN07_RECEIPT_QUANTITY_CONTRACT_INVALID', 'The two sealed recipes must resolve to one positive combined TEST_ONLY receipt amount for each of the six materials.');
  }
  return totals;
}

async function preflightMaterialReceivability(adminPage, scenario, qrReadPage, stockPage, chain) {
  const [materialsPayload, locationsPayload, unitsPayload, batchesPayload, areasPayload] = await Promise.all([
    apiGet(adminPage, '/api/materials?pageSize=10000'),
    apiGet(adminPage, '/api/locations?pageSize=10000'),
    apiGet(adminPage, '/api/material-units?pageSize=10000'),
    apiGet(qrReadPage, '/api/qr/batches?limit=500'),
    apiGet(qrReadPage, '/api/areas'),
  ]);
  const materialRows = records(materialsPayload);
  const units = records(unitsPayload);
  const receivingLocation = findExact(records(locationsPayload), (row) => normalized(row.code) === 'TEST_ONLY_QA_RECEIVING' && row.is_active === true,
    'RUN07_TEST_LOCATION_UNAVAILABLE', 'The named active TEST_ONLY receiving location is unavailable; no receipt was started.');
  const area = findExact(records(areasPayload), (row) => normalized(row.code) === 'ALMACEN' && row.is_active === true,
    'RUN07_WAREHOUSE_AREA_UNAVAILABLE', 'The active Almacén area needed for QR and receipt readbacks is unavailable.');
  if (Number(receivingLocation.area_id ?? receivingLocation.area?.id) !== Number(area.id)) {
    fail('RUN07_TEST_LOCATION_AREA_MISMATCH', 'The named TEST_ONLY receiving location is not in the active Almacén area.');
  }
  const materials = [];
  for (const materialId of scenario.references.materialIds.map(Number)) {
    const material = findExact(materialRows, (row) => Number(row.id) === materialId,
      'RUN07_MATERIAL_NOT_UNIQUE', 'A sealed RUN-07 material ID is not unique in the live application catalog.');
    const baseUnitId = Number(material.base_unit_id || material.base_unit?.id);
    const unit = findExact(units, (row) => Number(row.id) === baseUnitId && normalized(row.code) === 'KG' && row.is_active === true,
      'RUN07_MATERIAL_UNIT_MISMATCH', `Material ${materialId} does not resolve to an active KG base unit using its persisted base_unit_id.`);
    const evidence = chain.document.extensionEvidence;
    const index = evidence.insertedRecordIds.materialIds.map(Number).indexOf(materialId);
    const sealed = evidence.fixtureCatalog.materials[index];
    if (!sealed || material.is_active !== true || !String(sealed.name || '').includes('TEST_ONLY') ||
        !String(sealed.internal_code || '').includes('TEST-ONLY') || material.internal_code !== sealed.internal_code ||
        material.name !== sealed.name || material.description !== sealed.description || !String(material.description || '').includes(scenario.fixtureNamespace)) {
      fail('RUN07_MATERIAL_PROVENANCE_MISMATCH', `Material ${materialId} is not an active, namespaced TEST_ONLY fixture.`);
    }
    const [lotsPayload, inventoryPayload] = await Promise.all([
      apiGet(stockPage, `/api/warehouse/inventory/${materialId}/lotes`),
      apiGet(stockPage, `/api/warehouse/inventory?material_id=${materialId}`),
    ]);
    const lots = records(lotsPayload);
    const inventory = records(inventoryPayload).find((row) => Number(row.material_id || row.material?.id) === materialId);
    const quantity = Number(inventory?.available_quantity ?? inventory?.amount ?? 0);
    const orderedIds = scenario.references.materialIds.map(Number).sort((a,b) => a-b);
    const receiptIndex = orderedIds.indexOf(materialId) + 1;
    const recoveringFirst = process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX === '1' || process.env.TRACEFLOW_RUN07_RESUME_FULFILLED_ORDER === '1' || process.env.TRACEFLOW_RUN07_RESUME_STARTED_ORDER === '1' ||
      (process.env.TRACEFLOW_RUN07_RECOVER_COMMITTED_RECEIPT === '1' && materialId === orderedIds[0]);
    const mode = process.env.TRACEFLOW_RUN07_RESUME_PREPARED_PAIR === '1' ? 'prepared-pair' :
      process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX === '1' ? 'source-mixed' :
      process.env.TRACEFLOW_RUN07_RESUME_FULFILLED_ORDER === '1' ? 'fulfilled' : 'started';
    const exactRecoveredLot = recoveringFirst && require('./run07-resume-stock.v1.cjs').matchesResumeStock({
      mode, namespace:scenario.fixtureNamespace, receiptIndex, lots, inventoryKg:quantity });
    if (!exactRecoveredLot && (lots.some((row) => row.is_active === true && Number(row.available_amount) > 0) || quantity !== 0 || recoveringFirst)) {
      fail('RUN07_MATERIAL_STOCK_NOT_EMPTY', `Dedicated material ${materialId} already has stock; RUN-07 will not consume or reuse an existing lot.`);
    }
    materials.push(Object.freeze({ material, unit, lots, inventoryKg: quantity }));
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_VERIFIED_BATCHES !== '1' &&
      records(batchesPayload).some((batch) => String(batch.notes || '').includes(scenario.fixtureNamespace))) {
    fail('RUN07_NAMESPACE_ALREADY_USED', 'The exact RUN-07 namespace already appears in QR batches; duplicate setup is refused.');
  }
  return Object.freeze({ materials: Object.freeze(materials), receivingLocation, area });
}

async function receiveMaterialThroughUi(adminPage, { namespace, material, unit, location, qrCode, scanPayload, quantity, receiptIndex, journal, stockPage } = {}) {
  const folio = require('./industrial-receipt-folio.v1.cjs').receiptFolio(namespace, 'RUN-07', receiptIndex);
  if (typeof scanPayload !== 'string' || !scanPayload.startsWith('AGY:')) {
    fail('RUN07_ENCRYPTED_QR_REQUIRED', 'An authenticated thermal label preview is required for receipt navigation.');
  }
  await adminPage.goto(`${UI}/warehouse/receive?qr=${encodeURIComponent(scanPayload)}`, { waitUntil: 'domcontentloaded' });
  await expect(adminPage.getByRole('heading', { name: 'Recepción' })).toBeVisible();
  await adminPage.getByText('Buscar por código o nombre...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').fill(String(material.internal_code));
  const categoryPrefix = material.category?.code ? `${material.category.code} ` : '';
  const materialCode = material.internal_code || material.material_code?.code || '';
  const materialOption = adminPage.getByText(`${categoryPrefix}${materialCode} - ${material.name}`, { exact: true });
  await expect(materialOption).toHaveCount(1, { timeout: 20000 });
  await expect(materialOption).toBeVisible();
  await materialOption.click();
  await adminPage.getByPlaceholder('Ej. FAC-2023-001').fill(folio);
  await adminPage.getByText('Seleccionar localidad...', { exact: true }).click();
  await adminPage.getByPlaceholder('Buscar por código, nombre o descripción...').last().fill(String(location.code));
  await adminPage.getByText(`${location.code} - ${location.name}`, { exact: true }).click();
  await adminPage.getByPlaceholder('Ej. 1000').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 25').fill(String(quantity));
  await adminPage.getByPlaceholder('Ej. 12.50').fill('0');
  await adminPage.getByPlaceholder('Ej. Empaque dañado').fill(`${namespace}; TEST_ONLY RUN-07 synthetic material receipt ${receiptIndex}`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RECEIPT', materialId: Number(material.id), qrCode, quantity, folio });
  const result = await performUiWrite(adminPage, {
    pathname: '/api/reception', label: `RUN-07 receipt ${receiptIndex}`,
    validatePayload: (payload) => {
      if (normalized(payload?.qr_code_value) !== normalized(qrCode) || Number(payload?.material_id) !== Number(material.id) ||
          Number(payload?.location_id) !== Number(location.id) || Number(payload?.unit_id) !== Number(unit.id) ||
          Number(payload?.quantity) !== Number(quantity) || Number(payload?.presentation_quantity) !== Number(quantity) ||
          normalized(payload?.presentation_unit) !== 'KG' || Number(payload?.unit_cost) !== 0 || Number(payload?.total_cost) !== 0 ||
          String(payload?.folio || '') !== folio || !String(payload?.notes || '').includes(namespace) || !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_RECEIPT_REQUEST_MISMATCH', 'Visible receipt differs from the exact namespaced material, live KG base unit, zero-cost, and TEST_ONLY quantity contract.');
      }
    },
    action: () => adminPage.getByRole('button', { name: 'Guardar Material', exact: true }).click(),
  });
  await expect(adminPage.getByRole('heading', { name: '¡Recepción Exitosa!' })).toBeVisible({ timeout: 30000 });
  const lotRows = records(await apiGet(stockPage, `/api/warehouse/inventory/${material.id}/lotes`));
  const lot = findExact(lotRows, (row) => String(row.folio || '') === folio &&
    normalized(row.qr_code?.qr_code || row.qr_code?.industrialCode) === normalized(qrCode),
  'RUN07_RECEIPT_LOT_READBACK_MISSING', `Persisted application readback did not find the exact RUN-07 receipt lot ${receiptIndex}.`);
  if (!require('./industrial-receipt-lot-contract.v1.cjs').matchesReceiptLot({ lot, material, unit, quantity })) {
    fail('RUN07_RECEIPT_LOT_READBACK_MISMATCH', `RUN-07 receipt lot ${receiptIndex} differs from its exact TEST_ONLY material, unit, QR or quantity.`);
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RECEIPT', materialId: Number(material.id),
    lotId: Number(lot.id), qrCode, quantity: roundKg(lot.available_amount), unitId: Number(unit.id), folio });
  return Object.freeze({ lot, qrCode, quantity: roundKg(quantity), materialId: Number(material.id), unitId: Number(unit.id) });
}

async function fillManualScanner(page, expectedCode) {
  const scanner = page.getByRole('button', { name: 'Escribir código', exact: true }).last();
  await scanner.click();
  const field = page.getByPlaceholder('Escribe o pistolea el código QR...').last();
  await field.fill(String(expectedCode));
  await page.getByRole('button', { name: 'Ingresar', exact: true }).last().click();
}

async function scanContainerThroughVisibleUi(page, qrCode) {
  const container = page.getByRole('region', { name: 'Identificación de contenedores de mezcla' });
  await container.getByRole('button', { name: 'Escanear', exact: true }).click();
  await fillManualScanner(page, qrCode);
  await expect(container.getByText(qrCode, { exact: true })).toBeVisible();
  await expect(container.getByText(/1 de 1 QR listos para asignar/)).toBeVisible();
}

async function collectMixInputs(processPage, recipe, expectedMaterialQrCodes) {
  const inputs = [];
  for (const [index, row] of recipe.items.entries()) {
    const fifo = (Array.isArray(row.item.fifo_qrs) ? row.item.fifo_qrs : []).filter((candidate) =>
      Number(candidate.material_id || row.materialId) === row.materialId &&
      Number(candidate.amount || candidate.available_amount) >= row.quantity &&
      String(candidate.qr_code || candidate.qr || '').trim());
    if (!row.item.all_materials_available && row.item.all_materials_available !== undefined) {
      fail('RUN07_MIX_INPUT_NOT_AVAILABLE', `Backend formula detail reports material ${row.materialId} unavailable; no mix was submitted.`);
    }
    if (!fifo.length) fail('RUN07_MIX_FIFO_QR_MISSING', `Backend formula detail has no single FIFO QR with ${row.quantity} kg for material ${row.materialId}.`);
    const chosen = fifo[0];
    const qr = String(chosen.qr_code || chosen.qr).trim();
    if (!expectedMaterialQrCodes || normalized(expectedMaterialQrCodes[row.materialId]) !== normalized(qr)) {
      fail('RUN07_MIX_CHILD_QR_MISMATCH', `FIFO material ${row.materialId} is not the exact fulfilled TEST_ONLY ODC child; the mix was not started.`);
    }
    const amount = roundKg(chosen.amount || chosen.available_amount);
    const button = processPage.getByRole('button', { name: /^(Escanear costal\/WIP|Agregar WIP)$/ }).nth(index);
    await button.click();
    await fillManualScanner(processPage, qr);
    await expect(processPage.getByText(/QR Hijo Validado con Éxito/)).toBeVisible();
    const quantityField = processPage.getByPlaceholder('0.00').last();
    await quantityField.fill(String(row.quantity));
    await processPage.getByRole('button', { name: 'Confirmar Dosificación', exact: true }).click();
    inputs.push(Object.freeze({ qr_code: qr, quantity: row.quantity, material_id: row.materialId, sourceAvailableKg: amount }));
  }
  return Object.freeze(inputs);
}

async function mixThroughVisibleUi(processPage, { scenario, formula, recipe, containerQr, approver, actorUserId, sessionId, journal, expectedMaterialQrCodes } = {}) {
  const namespace = scenario.fixtureNamespace;
  const preDetails = await apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(formula.formulaId)}`);
  const currentRecipe = buildRecipe(preDetails, formula, scenario.references.materialIds);
  if (currentRecipe.items.some((item) => !item.item.fifo_qrs?.length)) {
    fail('RUN07_MIX_FIFO_EMPTY', 'Current backend WIP details contain no active FIFO QRs; the mix was not started.');
  }
  await processPage.goto(`${UI}/production/mixing`, { waitUntil: 'domcontentloaded' });
  await processPage.getByRole('button', { name: 'Preparar Nueva Mezcla', exact: true }).click();
  await expect(processPage.getByRole('heading', { name: /preparar mezcla/i })).toBeVisible();
  const formulaSelector = processPage.locator(`select:has(option[value="${Number(formula.formulaId)}"])`).first();
  await formulaSelector.selectOption(String(Number(formula.formulaId)));
  const extruderSelector = processPage.getByText('Extrusora destino *', { exact: true }).locator('xpath=../../..').locator('select');
  await expect(extruderSelector).toHaveCount(1);
  await extruderSelector.selectOption(String(Number(scenario.extruderId)));
  await processPage.locator('summary').filter({ hasText: 'Agregar nota (opcional)' }).click();
  await processPage.getByLabel('Nota para el registro de mezcla').fill(`[TEST_ONLY ${namespace}] RUN-07 ${formula.color} fixture; shift ${sessionId}`);
  await processPage.getByRole('button', { name: /Continuar a insumos/ }).click();
  await scanContainerThroughVisibleUi(processPage, containerQr);
  const inputs = await collectMixInputs(processPage, currentRecipe, expectedMaterialQrCodes);
  const requestNotes = `[TEST_ONLY ${namespace}] RUN-07 ${formula.color} fixture; shift ${sessionId}`;
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'MIX', formulaId: Number(formula.formulaId), formulaCode: formula.formulaCode,
    containerQr, inputCount: inputs.length, inputQrCodes: inputs.map((row) => row.qr_code) });
  let approvalProof = null;
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/mix', label: `RUN-07 mix ${formula.color}`,
    validatePayload: (payload) => {
      const expectedInputs = inputs.map(({ qr_code, quantity, material_id }) => ({ qr_code: normalized(qr_code), quantity: roundKg(quantity), material_id: Number(material_id) })).sort((a, b) => a.material_id - b.material_id);
      const observedInputs = (Array.isArray(payload?.inputs) ? payload.inputs : []).map((row) => ({
        qr_code: normalized(row.qr_code), quantity: roundKg(row.quantity), material_id: Number(row.material_id),
      })).sort((a, b) => a.material_id - b.material_id);
      if (Number(payload?.formula_id) !== Number(formula.formulaId) || Number(payload?.extruder_id) !== Number(scenario.extruderId) ||
          Number(payload?.container_count) !== 1 || canonicalJson(expectedInputs) !== canonicalJson(observedInputs) ||
          canonicalJson((payload?.container_qr_codes || []).map(normalized)) !== canonicalJson([normalized(containerQr)]) ||
          normalized(payload?.output_color) !== normalized(formula.color) || !String(payload?.notes || '').includes(namespace) ||
          !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_MIX_REQUEST_MISMATCH', `Visible mix POST differs from the exact ${formula.color} 250 kg/one-container v3 fixture contract.`);
      }
    },
    validateRequest: (request) => {
      if (!request.headers()['x-extrusion-mix-approval']) {
        fail('RUN07_MIX_APPROVAL_HEADER_MISSING', 'The real mix POST did not carry its server-issued one-use Admin/Superadmin approval.');
      }
    },
    action: async () => {
      const submit = processPage.getByRole('button', { name: /Registrar y encolar mezcla/ });
      await expect(submit).toBeEnabled();
      await submit.click();
      const dialog = processPage.getByRole('dialog', { name: 'Autorizar preparación de mezcla' });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Usuario o número de nómina de Admin/Superadmin').fill(approver.username);
      await dialog.getByLabel('Contraseña').fill(approver.password);
      approvalProof = await authorizeMixThroughVisibleUi(processPage, { approver, actorUserId });
    },
  });
  const persistedApproval = result.body?.metadata?.temporary_admin_approval;
  if (!approvalProof || !persistedApproval || persistedApproval.temporary !== true ||
      persistedApproval.operation !== 'EXTRUSION_MIX_PREPARATION' || Number(persistedApproval.actor_user_id) !== Number(actorUserId) ||
      Number(persistedApproval.approver_user_id) !== Number(approver.userId) || Number(persistedApproval.approver_user_id) === Number(actorUserId) ||
      !['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(roleCode(persistedApproval.approver_role_code)) ||
      !String(persistedApproval.approver_username || '').trim() || !/^[a-f0-9-]{36}$/i.test(String(persistedApproval.approval_id || '')) ||
      !Number.isFinite(Date.parse(persistedApproval.approved_at))) {
    fail('RUN07_PERSISTED_TEMP_APPROVAL_MISSING', 'The committed preparation did not persist the authentic separate Admin/Superadmin approval metadata for this supervisor actor.');
  }
  const responseObject = result.body?.data || result.body;
  const responseQr = String(responseObject?.queue?.consumption_order_qr_id || responseObject?.consumption_order_qr_id || containerQr);
  if (normalized(responseQr) !== normalized(containerQr)) fail('RUN07_MIX_RESPONSE_QR_MISMATCH', 'Mix response did not bind the exact submitted container QR.');
  const queues = records(await apiGet(processPage, '/api/extrusion/queue'));
  const machine = queues.find((group) => Number(group?.machine?.id) === Number(scenario.extruderId));
  const row = [machine?.active, ...(machine?.waiting || []), ...(machine?.paused || [])].filter(Boolean)
    .find((queue) => normalized(queue.consumption_order_qr_id) === normalized(containerQr));
  if (!row || Number(row.formula_id) !== Number(formula.formulaId) || row.formula?.code !== formula.formulaCode ||
      Number(row.shift_session_id) !== Number(sessionId) || Number(row.container_remaining_quantity_kg) !== 250 ||
      Number(row.output_pti_product_id) !== Number(formula.ptiProductId) || normalized(row.output_pti_color) !== normalized(formula.color)) {
    fail('RUN07_MIX_QUEUE_READBACK_MISMATCH', `Persisted queue readback does not bind the exact ${formula.color} TEST_ONLY formula, PTI, session and 250 kg container.`);
  }
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'MIX', formulaId: Number(formula.formulaId), formulaCode: formula.formulaCode,
    ptiProductId: Number(formula.ptiProductId), containerQr, queueId: Number(row.id), status: row.status,
    remainingKg: Number(row.container_remaining_quantity_kg), inputCount: inputs.length,
    approval: { actorUserId: Number(persistedApproval.actor_user_id), approverUserId: Number(persistedApproval.approver_user_id),
      approverRole: String(persistedApproval.approver_role_code), approvalId: String(persistedApproval.approval_id),
      approvedAt: String(persistedApproval.approved_at) } });
  return Object.freeze({ row, inputs, recipe: currentRecipe, status: row.status, approval: persistedApproval });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

async function createRackThroughVisibleUi(processPage, { qrCode, namespace, journal } = {}) {
  const addButton = processPage.getByRole('button', { name: 'Crear rack con QR', exact: true });
  await expect(addButton).toBeVisible();
  await addButton.click();
  const dialog = processPage.getByRole('dialog', { name: 'Registrar rack PTI' });
  await expect(dialog).toBeVisible();
  await dialog.getByTitle('Escanear QR virgen para el rack', { exact:true }).click();
  await fillManualScanner(processPage, qrCode);
  await expect(dialog.getByText(qrCode, { exact: true })).toBeVisible();
  await dialog.locator('#new-rack-capacity').fill('100');
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_CREATE', qrCode, maxCapacityPieces: 100 });
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/racks', label: 'RUN-07 TEST_ONLY rack creation',
    validatePayload: (payload) => {
      if (normalized(payload?.virgin_qr_code) !== normalized(qrCode) || Number(payload?.max_capacity) !== 100) {
        fail('RUN07_RACK_REQUEST_MISMATCH', 'Visible rack form did not submit the exact generated TEST_ONLY rack QR and sealed capacity.');
      }
    },
    action: () => dialog.getByRole('button', { name: 'Vincular QR y registrar Rack', exact: true }).click(),
  });
  const created = result.body?.rack || result.body;
  const racks = records(await apiGet(processPage, '/api/extrusion/racks'));
  const rack = findExact(racks, (row) => normalized(row.qr_code) === normalized(qrCode),
    'RUN07_RACK_READBACK_MISSING', 'The visible rack registration did not produce one exact application readback.');
  if (Number(rack.max_capacity) !== 100 || Number(rack.current_quantity) !== 0 ||
      (created?.id && Number(created.id) !== Number(rack.id))) fail('RUN07_RACK_READBACK_MISMATCH', 'Persisted TEST_ONLY rack differs from the exact 100-piece virgin rack contract.');
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_CREATE', qrCode, rackId: Number(rack.id),
    rackCode: String(rack.rack_code), maxCapacityPieces: Number(rack.max_capacity), currentPieces: Number(rack.current_quantity) });
  const labelDialog=processPage.getByRole('dialog',{name:'QR del rack',exact:true});
  await expect(labelDialog.getByText(qrCode,{exact:true})).toBeVisible();
  await labelDialog.getByRole('button',{name:'Cerrar',exact:true}).click();
  await expect(labelDialog).toBeHidden();
  return rack;
}

async function registerSourceProductionThroughUi(processPage, { scenario, sourceQueue, rackQrCodes, journal, recoveredRack } = {}) {
  const contract = scenario.syntheticMeasurementContract.sourceProduction;
  await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
  const queueToggle=processPage.locator('button[aria-controls="active-extrusion-queues"]');
  await expect(queueToggle).toBeVisible();
  if (await queueToggle.getAttribute('aria-expanded')!=='true') await queueToggle.click();
  const queueButton=processPage.locator('#active-extrusion-queues').getByRole('button')
    .filter({has:processPage.getByText(sourceQueue.consumption_order_qr_id,{exact:true})});
  await expect(queueButton).toHaveCount(1);
  await queueButton.click();
  await expect(queueToggle.getByText(`Extrusora ${Number(scenario.extruderId)} · mezcla activa`,{exact:true})).toBeVisible();
  await expect(processPage.getByText(scenario.source.ptiCode, { exact: false })).toBeVisible();
  await processPage.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
  const ingressStep = processPage.locator('.extrusion-ingress-step--count');
  await ingressStep.locator('input[placeholder="0"]').fill(String(contract.pieces));
  const createdRacks = [];
  for (const qrCode of rackQrCodes) {
    if (recoveredRack && qrCode===recoveredRack.qrCode) {
      const rows=records(await apiGet(processPage,'/api/extrusion/racks'));
      const rack=findExact(rows,r=>Number(r.id)===recoveredRack.id && r.qr_code===qrCode && r.rack_code===recoveredRack.rackCode &&
        r.status==='VACIO' && Number(r.max_capacity)===100 && Number(r.current_quantity)===0,
        'RUN07_PAIR_UNSAFE','Recovered rack no longer matches the verified record.');
      createdRacks.push(rack);
    } else createdRacks.push(await createRackThroughVisibleUi(processPage, { qrCode, namespace: scenario.fixtureNamespace, journal }));
  }
  assertIsolatedRackAllocation({ racks: records(await apiGet(processPage, '/api/extrusion/racks')),
    fixtureRackIds: createdRacks.map((rack) => rack.id), ptiProductId: scenario.source.ptiProductId,
    shiftSessionId: sourceQueue.shift_session_id });
  await expect(processPage.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true })).toBeEnabled();
  await processPage.getByRole('button', { name: 'Opciones Adicionales de Turno (Merma / Scrap y Observaciones)' }).click();
  await processPage.getByText('Merma / Scrap Operativo Estimado (Kg)',{exact:true}).locator('..').locator('input').fill(String(contract.estimatedScrapWeightKg));
  await processPage.getByText('Motivo de Merma',{exact:true}).locator('..').locator('select').selectOption(contract.scrapReason);
  await processPage.getByPlaceholder('Ej. natural, azul, negro').fill(String(scenario.source.color));
  await processPage.getByPlaceholder('Observaciones de empaque, lote o turno...')
    .fill(`[TEST_ONLY ${scenario.fixtureNamespace}] Synthetic rack ingress; no physical measurement asserted.`);
  journal({ event: 'UI_WRITE_DISPATCH_ARMED', operation: 'RACK_INGRESS', queueId: Number(sourceQueue.id),
    ptiProductId: Number(scenario.source.ptiProductId), pieces: Number(contract.pieces), netWeightKg: Number(contract.netWeightKg),
    estimatedScrapWeightKg: Number(contract.estimatedScrapWeightKg), rackQrCodes });
  const result = await performUiWrite(processPage, {
    pathname: '/api/extrusion/rack/scan', label: 'RUN-07 synthetic source PTI ingress',
    validatePayload: (payload) => {
      if (Number(payload?.pti_material_id) !== Number(scenario.source.ptiProductId) || Number(payload?.extruder_id) !== Number(scenario.extruderId) ||
          Number(payload?.quantity) !== Number(contract.pieces) || Number(payload?.estimated_scrap_weight_kg) !== Number(contract.estimatedScrapWeightKg) ||
          normalized(payload?.scrap_reason) !== normalized(contract.scrapReason) || normalized(payload?.scrap_category) !== 'OPERATIVA' ||
          normalized(payload?.scrap_color) !== normalized(scenario.source.color) || !String(payload?.notes || '').includes(scenario.fixtureNamespace) ||
          !String(payload?.notes || '').includes('TEST_ONLY')) {
        fail('RUN07_RACK_INGRESS_REQUEST_MISMATCH', 'Visible PTI ingress differs from the sealed synthetic 200 kg + 10 kg scrap TEST_ONLY contract.');
      }
    },
    action: () => processPage.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click(),
  });
  const body = result.body?.data || result.body;
  const productionEntries = Array.isArray(body?.production_entries) ? body.production_entries : (body?.production_entry ? [body.production_entry] : []);
  const totalEntryNetKg = roundKg(productionEntries.reduce((sum, row) => sum + Number(row?.net_weight_kg || 0), 0));
  const totalEntryConsumedKg = roundKg(productionEntries.reduce((sum, row) => sum + Number(row?.mixture_consumed_kg || 0), 0));
  const totalEntryPieces = productionEntries.reduce((sum, row) => sum + Number(row?.pieces || 0), 0);
  const createdRackIds = createdRacks.map((rack) => Number(rack.id)).sort((a, b) => a - b);
  const productionRackIds = productionEntries.map((row) => Number(row?.rack_id)).sort((a, b) => a - b);
  if (!body?.production_entry || productionEntries.length !== Number(contract.rackCount) ||
      canonicalJson(productionRackIds) !== canonicalJson(createdRackIds) || totalEntryNetKg !== Number(contract.netWeightKg) ||
      totalEntryConsumedKg !== Number(contract.netWeightKg) + Number(contract.estimatedScrapWeightKg) ||
      totalEntryPieces !== Number(contract.pieces) || !body?.scrap_logged ||
      Number(body.scrap_logged.estimated_weight_kg) !== Number(contract.estimatedScrapWeightKg) ||
      body.scrap_logged.actual_weight_kg !== null) {
    fail('RUN07_RACK_INGRESS_RESPONSE_MISMATCH', 'Committed ingress did not return two exact rack allocations whose production entries total 180 kg/200 pieces plus 10 kg estimated scrap.');
  }
  const [balance, queueGroups, rackRows, mixTraceability, rackTraceability] = await Promise.all([
    apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    apiGet(processPage, '/api/extrusion/queue'),
    apiGet(processPage, '/api/extrusion/racks'),
    apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    Promise.all(rackQrCodes.map((qrCode) => apiGet(processPage, `/api/traceability/scan/${encodeURIComponent(qrCode)}`))),
  ]);
  if (Number(balance.batch_size_kg) !== 250 || Number(balance.good_output_kg) !== 180 || Number(balance.total_scrap_kg) !== 10 ||
      Number(balance.remaining_mixture_kg) !== 60 || Number(balance.scrap_records_count) !== 1) {
    fail('RUN07_SOURCE_PRODUCTION_BALANCE_MISMATCH', 'Persisted mass-balance readback does not reconcile 250 = 180 + 10 + 60 kg.');
  }
  const group = records(queueGroups).find((row) => Number(row?.machine?.id) === Number(scenario.extruderId));
  const active = group?.active;
  const sourceRackRows = records(rackRows).filter((row) => rackQrCodes.some((code) => normalized(row.qr_code) === normalized(code)));
  if (Number(active?.id) !== Number(sourceQueue.id) || active.status !== 'ACTIVA' ||
      Number(active.container_remaining_quantity_kg) !== 60 || sourceRackRows.length !== 2 ||
      sourceRackRows.reduce((sum, row) => sum + Number(row.current_quantity), 0) !== Number(contract.pieces) ||
      sourceRackRows.some((row) => Number(row.current_pti_product_id) !== Number(scenario.source.ptiProductId) ||
        Number(row.current_quantity) !== Number(contract.rackCapacityPieces) || Number(row.max_capacity) !== Number(contract.rackCapacityPieces) ||
        Number(row.custody_shift_session_id) !== Number(sourceQueue.shift_session_id)) ||
      canonicalJson(sourceRackRows.map((row) => Number(row.id)).sort((a, b) => a - b)) !== canonicalJson(createdRackIds)) {
    fail('RUN07_SOURCE_QUEUE_OR_RACK_READBACK_MISMATCH', 'Persisted rack custody or active source queue differs from the authorized TEST_ONLY production.');
  }
  require('./run07-genealogy-dto-proof.v1.cjs').assertRun07Genealogy({mixTraceability,rackTraceability,sourceQueue,scenario,
    productionEntries,sourceRackRows});
  journal({ event: 'PERSISTED_READBACK_VERIFIED', operation: 'RACK_INGRESS', queueId: Number(sourceQueue.id),
    productionEntryIds: productionEntries.map((row) => Number(row.id)), scrapId: Number(body.scrap_logged.id), goodKg: Number(balance.good_output_kg),
    estimatedScrapKg: Number(balance.total_scrap_kg), remainingKg: Number(balance.remaining_mixture_kg), rackIds: sourceRackRows.map((row) => Number(row.id)) });
  return Object.freeze({ balance, active, productionEntry: body.production_entry, productionEntries: Object.freeze(productionEntries),
    scrap: body.scrap_logged, racks: Object.freeze(sourceRackRows) });
}

async function readRecoveredSourceIngress(processPage,{scenario,sourceQueue,rackQrCodes,proof,journal}) {
  const [balance,rows,mixTraceability,rackTraceability]=await Promise.all([
    apiGet(processPage,`/api/extrusion/mass-balance/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    apiGet(processPage,'/api/extrusion/racks'),
    apiGet(processPage,`/api/traceability/scan/${encodeURIComponent(sourceQueue.consumption_order_qr_id)}`),
    Promise.all(rackQrCodes.map(q=>apiGet(processPage,`/api/traceability/scan/${encodeURIComponent(q)}`)))
  ]);
  const racks=records(rows).filter(r=>proof.racks.some(p=>p.rackId===Number(r.id) && p.qrCode===r.qr_code));
  if (Number(sourceQueue.id)!==proof.queueId || racks.length!==2 || Number(balance.batch_size_kg)!==250 ||
      Number(balance.good_output_kg)!==180 || Number(balance.total_scrap_kg)!==10 || Number(balance.remaining_mixture_kg)!==60 ||
      Number(balance.scrap_records_count)!==1 || racks.some(r=>Number(r.current_quantity)!==100 || Number(r.max_capacity)!==100 ||
      Number(r.current_pti_product_id)!==Number(scenario.source.ptiProductId) || Number(r.custody_shift_session_id)!==Number(sourceQueue.shift_session_id))) {
    fail('RUN07_PAIR_UNSAFE','Recovered ingress API readback differs from the independently verified persisted proof.');
  }
  require('./run07-genealogy-dto-proof.v1.cjs').assertRun07Genealogy({mixTraceability,rackTraceability,sourceQueue,scenario,
    productionEntries:proof.productionEntries,sourceRackRows:racks});
  journal({event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_INGRESS',queueId:proof.queueId,
    productionEntryIds:proof.productionEntries.map(e=>e.id),scrapId:proof.scrapId,goodKg:180,estimatedScrapKg:10,remainingKg:60,
    rackIds:racks.map(r=>Number(r.id))});
  return {balance,productionEntries:proof.productionEntries,scrap:{id:proof.scrapId},racks};
}

async function assertQrNamespaceFresh(adminPage, processPage, scenario, bindingFile, journalFile) {
  if (fs.existsSync(bindingFile) || (fs.existsSync(journalFile) && process.env.TRACEFLOW_RUN07_RESUME_PREFLIGHT !== '1')) fail('RUN07_NAMESPACE_ARTIFACT_EXISTS', 'A RUN-07 binding or preparation journal already exists; no duplicate setup is allowed.');
  const [batches, queues, materials] = await Promise.all([
    apiGet(processPage, '/api/qr/batches?limit=500'),
    apiGet(processPage, '/api/extrusion/queue'),
    apiGet(adminPage, '/api/materials?pageSize=10000'),
  ]);
  const matchingBatches = records(batches).filter((row) => String(row.notes || '').includes(scenario.fixtureNamespace));
  if (matchingBatches.length && (process.env.TRACEFLOW_RUN07_RESUME_VERIFIED_BATCHES !== '1' || matchingBatches.length > 3)) {
    fail('RUN07_NAMESPACE_ALREADY_USED', 'The sealed RUN-07 TEST_ONLY namespace already has QR batches; duplicate setup is refused.');
  }
  if ((process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX !== '1' && JSON.stringify(queues).includes(scenario.fixtureNamespace)) ||
      records(materials).some((row) => scenario.references.materialIds.map(Number).includes(Number(row.id)) &&
        String(row.description || '').includes(scenario.fixtureNamespace) === false)) {
    fail('RUN07_NAMESPACE_READBACK_MISMATCH', 'The exact sealed namespace is not cleanly isolated from any preexisting run records.');
  }
}

async function assertQueueMachineEmpty(processPage, machineId) {
  const groups = records(await apiGet(processPage, '/api/extrusion/queue'));
  const group = groups.find((row) => Number(row?.machine?.id) === Number(machineId));
  if (!group || group.active || (group.waiting || []).length || (group.paused || []).length) {
    fail('RUN07_MACHINE_QUEUE_NOT_EMPTY', 'EXT-02 has existing active, waiting or paused work; RUN-07 will not queue behind or modify it.');
  }
  return group;
}

async function prepareScenarioReadbacks(adminPage, processPage, stockPage, chain, expectedInstanceId) {
  const targetResponse = await processPage.request.get(`${API}/api/health/test-target`);
  const targetHealthResponse={status:targetResponse.status(),body:await targetResponse.json().catch(()=>null)};
  const target = assertIndustrialTargetResponse(targetHealthResponse.status,targetHealthResponse.body,expectedInstanceId);
  const scenario = run07.scenarioFor(chain);
  if (!scenario || scenario.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || scenario.extruderCode !== 'EXT-02' ||
      Number(scenario.extruderId) !== 2 || scenario.source.color !== 'AZUL' || scenario.target.color !== 'VERDE' ||
      Number(scenario.source.batchSizeKg) !== 250 || Number(scenario.target.batchSizeKg) !== 250 ||
      Number(scenario.source.containerCount) !== 1 || Number(scenario.target.containerCount) !== 1 ||
      scenario.syntheticMeasurementContract?.sourceProduction?.physicalEvidence !== false) {
    fail('RUN07_V3_SCENARIO_INVALID', 'The protected v3 seal does not define the exact one-container 250 kg A/B scenario and synthetic source production contract.');
  }
  const supervisorMe = assertAuthMe(await apiGet(processPage, '/api/auth/me'), 'SUPERVISOR_EXTRUSION', 'EXTRUSION', ['extrusion.formulas.manage', 'qr.read']);
  const adminMe = assertAuthMe(await apiGet(adminPage, '/api/auth/me'), 'ADMIN_ALM', 'ALMACEN', []);
  if (!['qr.generate', 'qr.create'].some((permission) => adminMe.permissions.includes(permission))) fail('RUN07_QR_GENERATE_PERMISSION_MISSING', 'ADMIN_ALM lacks effective QR generation permission.');
  const stockAuth = validateWarehouseObserverIdentity(200, await apiGet(stockPage, '/api/auth/me'), adminMe.areaId);
  if (!stockAuth.valid) fail('RUN07_STOCK_OBSERVER_INVALID', 'SUP_ALM did not prove effective inventory and lot read access.');
  const session = await apiGet(processPage, '/api/extrusion/shifts/session/active');
  if (session?.status !== 'ABIERTO' || session.is_expired === true || session.handoff_ready_at || !Number.isSafeInteger(Number(session.id)) || Number(session.supervisor_id || session.supervisor?.id) !== supervisorMe.userId) {
    fail('RUN07_SHIFT_POLICY_BLOCKED', 'No exact active shift owned by the protected RUN-07 supervisor is available; the runner will not open or reassign a shift.');
  }
  const [machines, formulasPayload, ptisPayload, formulaSourceDetail, formulaTargetDetail, materialPrep, racksPayload] = await Promise.all([
    apiGet(processPage, '/api/extrusion/machines'),
    apiGet(processPage, '/api/extrusion/floor-formulas'),
    apiGet(processPage, '/api/extrusion/pti-products?is_active=true'),
    apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(scenario.source.formulaId)}`),
    apiGet(processPage, `/api/extrusion/formulas/${encodeURIComponent(scenario.target.formulaId)}`),
    preflightMaterialReceivability(adminPage, scenario, processPage, stockPage, chain),
    apiGet(processPage, '/api/extrusion/racks'),
  ]);
  if (!records(machines).some((row) => Number(row.id) === 2 && row.code === 'EXT-02' && Number(row.machine_number) === 2 && row.is_active === true)) {
    fail('RUN07_MACHINE_READBACK_INVALID', 'Live machine GET did not confirm the exact active EXT-02/id 2.');
  }
  const formulaSource = findExact(records(formulasPayload), (row) => Number(row.id) === Number(scenario.source.formulaId) && row.code === scenario.source.formulaCode,
    'RUN07_SOURCE_FORMULA_MISSING', 'Live formula catalog does not contain the exact sealed source formula A.');
  const formulaTarget = findExact(records(formulasPayload), (row) => Number(row.id) === Number(scenario.target.formulaId) && row.code === scenario.target.formulaCode,
    'RUN07_TARGET_FORMULA_MISSING', 'Live formula catalog does not contain the exact sealed target formula B.');
  if (formulaSource.is_active !== true || formulaTarget.is_active !== true || Number(formulaSource.batch_size_kg) !== 250 || Number(formulaTarget.batch_size_kg) !== 250) {
    fail('RUN07_FORMULA_CATALOG_MISMATCH', 'Live RUN-07 formulas are not both active 250 kg formulas.');
  }
  const sourcePti = findExact(records(ptisPayload), (row) => Number(row.id) === Number(scenario.source.ptiProductId) &&
    row.code === scenario.source.ptiCode && Number(row.formula_id) === Number(scenario.source.formulaId),
  'RUN07_SOURCE_PTI_MISSING', 'Live PTI catalog does not contain the exact sealed source PTI linked to formula A.');
  const targetPti = findExact(records(ptisPayload), (row) => Number(row.id) === Number(scenario.target.ptiProductId) &&
    row.code === scenario.target.ptiCode && Number(row.formula_id) === Number(scenario.target.formulaId),
  'RUN07_TARGET_PTI_MISSING', 'Live PTI catalog does not contain the exact sealed target PTI linked to formula B.');
  for (const [pti, formula, color] of [[sourcePti, scenario.source, 'AZUL'], [targetPti, scenario.target, 'VERDE']]) {
    const unitWeight = Number(pti.net_unit_weight_kg ?? pti.unit_weight_kg);
    if (pti.is_active !== true || normalized(pti.color) !== color || unitWeight !== 0.9 || Number(formula.containerCount) !== 1) {
      fail('RUN07_PTI_CONTRACT_MISMATCH', `Live ${color} PTI differs from the sealed active 0.9 kg net synthetic output identity.`);
    }
  }
  const ids = scenario.references.materialIds.map(Number);
  const sourceRecipe = buildRecipe(formulaSourceDetail, scenario.source, ids);
  const targetRecipe = buildRecipe(formulaTargetDetail, scenario.target, ids);
  if (canonicalJson(ids.slice().sort((a, b) => a - b)) !== canonicalJson([...new Set([...sourceRecipe.items, ...targetRecipe.items].map((row) => row.materialId))].sort((a, b) => a - b))) {
    fail('RUN07_MATERIAL_RECIPE_SET_MISMATCH', 'The exact six TEST_ONLY material references do not cover the live A/B formula ingredients.');
  }
  const receiptQuantities = mapReceiptQuantities(sourceRecipe, targetRecipe);
  const sourceProduction = scenario.syntheticMeasurementContract.sourceProduction;
  if (Number(sourceProduction?.pieces) !== 200 || Number(sourceProduction?.netWeightKg) !== 180 ||
      Number(sourceProduction?.estimatedScrapWeightKg) !== 10 || Number(sourceProduction?.rackCapacityPieces) !== 100 ||
      Number(sourceProduction?.rackCount) !== 2 || Number(sourcePti.net_unit_weight_kg ?? sourcePti.unit_weight_kg) !== 0.9) {
    fail('RUN07_SOURCE_PRODUCTION_CONTRACT_MISMATCH', 'The sealed source production and rack configuration does not reconcile to the fixed 180+10+60 kg balance.');
  }
  const ext2Racks = records(racksPayload).filter((row) => Number(row.custody_shift_session_id || 0) === Number(session.id) ||
    (!row.custody_shift_session_id && Number(row.current_quantity || 0) === 0 && row.status === 'VACIO'));
  const expectedRecoveredRacks=process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_INGRESS === '1' ? 2 : 1;
  if (ext2Racks.length && (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_RACK !== '1' || ext2Racks.length!==expectedRecoveredRacks)) {
    fail('RUN07_RACK_FIXTURE_ISOLATION_BLOCKED', 'Existing available empty racks could absorb synthetic output; RUN-07 will not modify an unbound rack.');
  }
  if (process.env.TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX !== '1') await assertQueueMachineEmpty(processPage, scenario.extruderId);
  await assertQrNamespaceFresh(adminPage, processPage, scenario, BINDING_FILE,
    path.join(STORE, `run07-production-change-prep.v5.${scenario.executionKey}.journal.jsonl`));
  return Object.freeze({ target, targetHealthResponse, scenario, session, supervisorMe, adminMe, materialPrep, sourceRecipe, targetRecipe, receiptQuantities, rackCandidates:ext2Racks,
    sourcePti, targetPti, sourceFormula: formulaSource, targetFormula: formulaTarget });
}

async function addContainerQrToMix(page, qrCode) {
  await page.getByRole('button', { name: 'Escanear', exact: true }).click();
  await fillManualScanner(page, qrCode);
  await expect(page.getByText(qrCode, { exact: true })).toBeVisible();
}

test.describe.serial('RUN-07 v3 · preparación operativa por UI · TEST_ONLY', () => {
  test('prepare six material receipts, source/target mixes, 200+10 source ingress, then seal binding', async ({ browser }, testInfo) => {
    test.setTimeout(720000);
    test.skip(!ENABLED, 'RUN-07 visible fixture writes are opt-in and remain disabled until owner seal and orchestration lease are supplied.');
    if (READ_ONLY) readOnlyGate.assertReadOnlyEnvironment(process.env);
    if (!REVIEWED || !WRITE_LEASE) fail('RUN07_ORCHESTRATOR_GATE_REQUIRED', 'The orchestrator must review RUN-07 v3 and grant the exclusive writer lease before any UI write.');
    assertProtectedStore();
    if (new URL(UI).origin !== UI || new URL(API).origin !== API) fail('RUN07_ORIGIN_INVALID', 'RUN-07 is pinned to the approved local UI/API origins.');
    const releaseWriteLock = acquireWriteLock();
    let journal;
    let journalFile;
    let stage='preflight';
    try {
      const expectedInstanceId = readIndustrialExpectedInstanceId(LOCAL);
      const chain = extensionV3.readAndVerifyExtensionChainV3({ localDataDir: LOCAL, expectedInstanceId });
      if (!chain || chain.chainVersion !== 3 || chain.version !== 3) fail('RUN07_V3_SEAL_REQUIRED', 'RUN-07 v3 protected seal is missing or invalid; no UI action was attempted.');
      const operatingSeal=extensionV5.readV5({localDataDir:LOCAL,expectedInstanceId});
      run07.operationalSealReference(operatingSeal,chain,expectedInstanceId);
      const scenario = run07.scenarioFor(chain);
      if (!scenario?.executionKey || !/^[A-F0-9-]{36}$/i.test(String(scenario.executionKey))) fail('RUN07_EXECUTION_KEY_MISSING', 'The sealed RUN-07 scenario has no execution-bound UUID.');
        const processActor = process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16'
          ? require('./run06-visible-preparation-helpers.v1.cjs').loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION')
          : loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
      const warehouseActor = loadWarehouseAdminCredentials(STORE);
      const stockActor = loadActor('SUP_ALM', 'ALMACEN');
      const approver = loadMixApprover();
      const contextOptions={viewport:{width:1365,height:900},...(READ_ONLY ? {serviceWorkers:'block'} : {})};
      const adminContext = await browser.newContext(contextOptions);
      const processContext = await browser.newContext(contextOptions);
      const stockContext = await browser.newContext(contextOptions);
      for (const context of [adminContext, processContext, stockContext]) context.setDefaultTimeout(15000);
      const loginWindows=new Map();
      if (READ_ONLY) {
        for (const context of [adminContext,processContext,stockContext]) {
          const window={open:false};
          loginWindows.set(context,window);
          await context.route('**/*',async route=>{
            const request=route.request(),method=request.method(),url=request.url();
            if (!readOnlyGate.requestAllowed({method,url},API,window.open)) return route.abort('blockedbyclient');
            if (method==='POST') window.open=false;
            return route.continue();
          });
        }
      }
      const authenticate=async(context,page,account,role,area)=>{
        const window=loginWindows.get(context);
        if (window) window.open=true;
        try { return await loginVisible(page,account,role,area); }
        finally { if (window) window.open=false; }
      };
      try {
        const adminPage = await adminContext.newPage();
        const processPage = await processContext.newPage();
        const stockPage = await stockContext.newPage();
        const [adminUser, supervisorUser] = await Promise.all([
          authenticate(adminContext,adminPage, warehouseActor, 'ADMIN_ALM', 'ALMACEN'),
          authenticate(processContext,processPage, processActor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION'),
        ]);
        await authenticate(stockContext,stockPage, stockActor, 'SUP_ALM', 'ALMACEN');
        if (!Number(adminUser.id) || !Number(supervisorUser.id)) fail('RUN07_LOGIN_USER_ID_MISSING', 'Visible login did not return persisted user identities.');

        // One immediate read-only gate checks exact target, v3 fingerprint and
        // all 60 guards before any visible UI mutation is allowed.
        await industrialGlobalSetup();
        const prepared = await prepareScenarioReadbacks(adminPage, processPage, stockPage, chain, expectedInstanceId);
        stage='journal and persisted proof';
        const journalName = `run07-production-change-prep.v5.${scenario.executionKey}.journal.jsonl`;
        journalFile = path.join(STORE, journalName);
        journal = await createPreparationJournal(journalFile, {
          timestamp: new Date().toISOString(), event: 'PREFLIGHT_VERIFIED', runId: 'RUN-07', testOnly: true,
          target: { database: prepared.target.database, host: prepared.target.host, port: prepared.target.port, instanceId: expectedInstanceId },
          chainSha256: chain.fileSha256, namespace: scenario.fixtureNamespace, executionKey: scenario.executionKey,
          guards: 60, fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256,
          supervisorUserId: prepared.supervisorMe.userId, adminAlmUserId: prepared.adminMe.userId, shiftSessionId: Number(prepared.session.id),
        }, { materialIds: prepared.materialPrep.materials.map((row) => Number(row.material.id)), quantities: prepared.receiptQuantities,
          locationId: Number(prepared.materialPrep.receivingLocation.id), areaId: Number(prepared.supervisorMe.areaId),
          warehouseAreaId: Number(prepared.materialPrep.area.id), sourceFormulaId:Number(scenario.source.formulaId),
          sourceFormulaCode:scenario.source.formulaCode, formulaIds:[Number(scenario.source.formulaId), Number(scenario.target.formulaId)],
          sourceMaterialIds:prepared.sourceRecipe.items.map(row=>Number(row.materialId)), sourceItems:prepared.sourceRecipe.items.map(row=>({materialId:Number(row.materialId), quantity:row.quantity})),
          sourceFormula:scenario.source, targetFormula:scenario.target,
          targetItems:prepared.targetRecipe.items.map(row=>({materialId:Number(row.materialId),quantity:row.quantity})),
          extruderId:Number(scenario.extruderId), approverId:Number(approver.userId),
          rackCandidates:prepared.rackCandidates,
          stockLots:prepared.materialPrep.materials.map(row=>({materialId:Number(row.material.id),lots:row.lots})) });
        if (READ_ONLY && (journal.recoveredBatches?.length!==3 || journal.recoveredReceipts?.length!==6 ||
            !journal.recoveredChildQrs || !journal.recoveredPreparedPair || !journal.recoveredIngress)) {
          fail('RUN07_READONLY_GATE','Complete persisted recovery evidence is required before the flow.');
        }

        // Three unique batches are generated via the existing UI: six
        // Almacén material QRs, two Extrusión container QRs and two rack QRs.
        const materialBatch = journal.recoveredBatches?.[0] || journal.recoveredMaterialBatch || await createIndustrialQrBatch({ warehousePage: adminPage, processPage, runId: 'RUN-07', area: 'ALMACEN', quantity: 6,
          namespace: scenario.fixtureNamespace, label: 'material inputs', journal });
        const containerBatch = journal.recoveredBatches?.[1] || await createIndustrialQrBatch({ warehousePage: adminPage, processPage, runId: 'RUN-07', area: 'EXTRUSION', quantity: 2,
          namespace: scenario.fixtureNamespace, label: 'mix containers', journal });
        const rackBatch = journal.recoveredBatches?.[2] || await createIndustrialQrBatch({ warehousePage: adminPage, processPage, runId: 'RUN-07', area: 'EXTRUSION', quantity: 2,
          namespace: scenario.fixtureNamespace, label: 'PTI racks', journal });
        const materialRows = prepared.materialPrep.materials.slice().sort((a, b) => Number(a.material.id) - Number(b.material.id));
        const materialTokens = materialBatch.tokens.slice().sort((a, b) => normalized(a.code).localeCompare(normalized(b.code)));
        const receiptRefs = [];
        for (const [index, fixture] of materialRows.entries()) {
          const amount = prepared.receiptQuantities.get(Number(fixture.material.id));
          if (!(amount > 0)) fail('RUN07_RECEIPT_QUANTITY_MISSING', `Sealed ingredient material ${fixture.material.id} has no positive combined recipe amount.`);
          if (journal.recoveredReceipts || (index === 0 && journal.recoveredReceipt)) {
            const recovered = journal.recoveredReceipts?.[index] || journal.recoveredReceipt;
            if (Number(recovered.materialId) !== Number(fixture.material.id) || recovered.qrCode !== materialTokens[index].code ||
                recovered.quantity !== amount || Number(recovered.unitId) !== Number(fixture.unit.id)) {
              fail('RUN07_RECOVERED_RECEIPT_MISMATCH', 'Recovered receipt does not match the exact first material and QR.');
            }
            receiptRefs.push({ lot: { id: recovered.lotId, qr_code: { qr_code: recovered.qrCode } }, qrCode: recovered.qrCode, quantity: recovered.quantity,
              materialId: recovered.materialId, unitId: recovered.unitId, internalCode: fixture.material.internal_code });
            continue;
          }
          const scanPayload = await previewIndustrialQr({ page: adminPage, runId: 'RUN-07', namespace: scenario.fixtureNamespace,
            batch: materialBatch.batch, token: materialTokens[index] });
          const receipt = await receiveMaterialThroughUi(adminPage, { namespace: scenario.fixtureNamespace,
            material: fixture.material, unit: fixture.unit, location: prepared.materialPrep.receivingLocation,
            qrCode: materialTokens[index].code, scanPayload, quantity: amount, receiptIndex: index + 1, journal, stockPage });
          receiptRefs.push({ ...receipt, internalCode: fixture.material.internal_code });
        }
        if (receiptRefs.length !== 6) fail('RUN07_RECEIPT_COUNT_INVALID', 'RUN-07 requires six independent namespaced TEST_ONLY receipts before either mix.');
        const expectedMaterialQrCodes = journal.recoveredChildQrs || await fulfillOrder({ admin: adminPage, processPage, plan: { ...scenario, runId: 'RUN-07' },
          receipts: receiptRefs, areaId: prepared.supervisorMe.areaId, journal, resume: journal.recoveredOrder });

        // The workflow requires an existing open shift and authenticated
        // temporary Admin approval for each mix; no shift is opened here.
        let sourceMix;
        if (journal.recoveredPreparedPair) {
          const groups=records(await apiGet(processPage,'/api/extrusion/queue'));
          const group=groups.find(g=>Number(g.machine?.id)===Number(scenario.extruderId));
          const row=group?.active, proof=journal.recoveredPreparedPair;
          if (!row || Number(row.id)!==proof.sourceQueueId || row.status!=='ACTIVA' ||
              row.consumption_order_qr_id!==containerBatch.tokens[0].code || Number(row.formula_id)!==Number(scenario.source.formulaId)) {
            fail('RUN07_PAIR_UNSAFE','The verified source queue is no longer active.');
          }
          sourceMix={row,status:row.status};
        } else if (journal.recoveredSourceMix) {
          const groups=records(await apiGet(processPage, '/api/extrusion/queue'));
          const group=groups.find(g=>Number(g.machine?.id)===Number(scenario.extruderId));
          const rows=[group?.active,...(group?.waiting||[]),...(group?.paused||[])].filter(q=>q && Number(q.id)===Number(journal.recoveredSourceMix.queueId));
          if (rows.length!==1 || rows[0].status!=='EN_ESPERA' || rows[0].consumption_order_qr_id!==containerBatch.tokens[0].code) {
            fail('RUN07_SOURCE_MIX_UNSAFE', 'The verified persisted source queue changed before activation.');
          }
          sourceMix={row:rows[0],status:rows[0].status};
        } else {
          sourceMix=await mixThroughVisibleUi(processPage, { scenario, formula: scenario.source,
            recipe: prepared.sourceRecipe, containerQr: containerBatch.tokens[0].code, approver,
            actorUserId: Number(prepared.supervisorMe.userId), sessionId: Number(prepared.session.id), journal, expectedMaterialQrCodes });
        }
        if (!journal.recoveredPreparedPair) {
          if (sourceMix.status!=='EN_ESPERA') fail('RUN07_SOURCE_QUEUE_INVALID', 'The source MIX must be waiting before explicit activation.');
          const activated=await require('./run07-queue-activation-ui.v1.cjs').activateQueueThroughUi(processPage, {
            queue:sourceMix.row, scenario, sessionId:Number(prepared.session.id), journal });
          sourceMix={...sourceMix,row:activated.row,status:activated.row.status};
        }
        if (sourceMix.status!=='ACTIVA') fail('RUN07_SOURCE_QUEUE_NOT_ACTIVE', 'The source queue was not activated by the authorized UI flow.');
        const sourceInitialBalance = await apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[0].code)}`);
        const recoveredIngress=Boolean(journal.recoveredIngress);
        if (Number(sourceInitialBalance.batch_size_kg) !== 250 || Number(sourceInitialBalance.remaining_mixture_kg) !== (recoveredIngress?60:250) ||
            Number(sourceInitialBalance.good_output_kg) !== (recoveredIngress?180:0) || Number(sourceInitialBalance.total_scrap_kg) !== (recoveredIngress?10:0)) {
          fail('RUN07_SOURCE_INITIAL_BALANCE_INVALID', 'Fresh source mix did not read back as an untouched 250 kg container before PTI ingress.');
        }

        let targetMix;
        if (journal.recoveredPreparedPair) {
          const groups=records(await apiGet(processPage,'/api/extrusion/queue'));
          const group=groups.find(g=>Number(g.machine?.id)===Number(scenario.extruderId));
          const matches=(group?.waiting||[]).filter(q=>Number(q.id)===journal.recoveredPreparedPair.targetQueueId &&
            q.status==='EN_ESPERA' && q.consumption_order_qr_id===containerBatch.tokens[1].code &&
            Number(q.formula_id)===Number(scenario.target.formulaId));
          if (matches.length!==1) fail('RUN07_PAIR_UNSAFE','The verified target queue is no longer waiting.');
          targetMix={row:matches[0],status:matches[0].status};
        } else targetMix = await mixThroughVisibleUi(processPage, { scenario, formula: scenario.target,
          recipe: prepared.targetRecipe, containerQr: containerBatch.tokens[1].code, approver,
          actorUserId: Number(prepared.supervisorMe.userId), sessionId: Number(prepared.session.id), journal, expectedMaterialQrCodes });
        if (targetMix.status !== 'EN_ESPERA') fail('RUN07_TARGET_FIFO_STATUS_INVALID', 'The second visible RUN-07 mix did not remain first-in-waiting behind source A.');
        const waitingQueues = records(await apiGet(processPage, '/api/extrusion/queue'));
        const waitingGroup = waitingQueues.find((row) => Number(row?.machine?.id) === Number(scenario.extruderId));
        if (Number(waitingGroup?.active?.id) !== Number(sourceMix.row.id) || waitingGroup?.waiting?.length !== 1 ||
            Number(waitingGroup.waiting[0].id) !== Number(targetMix.row.id)) {
          fail('RUN07_FIFO_READBACK_INVALID', 'EXT-02 queue GET did not prove source A active and target B next in FIFO order.');
        }

        // Create two isolated 100-piece racks through the visible rack form,
        // then persist a synthetic PTI ingress through the existing UI route.
        let ingress;
        if (recoveredIngress) {
          ingress=await readRecoveredSourceIngress(processPage,{scenario,sourceQueue:sourceMix.row,
            rackQrCodes:rackBatch.tokens.map(r=>r.code),proof:journal.recoveredIngress,journal});
        } else {
          await processPage.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
          await expect(processPage.getByText(scenario.source.ptiCode, { exact: false })).toBeVisible();
          await processPage.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
          await processPage.locator('.extrusion-ingress-step--count input[placeholder="0"]').fill(String(scenario.syntheticMeasurementContract.sourceProduction.pieces));
          ingress = await registerSourceProductionThroughUi(processPage, { scenario, sourceQueue: sourceMix.row,
            rackQrCodes: rackBatch.tokens.map((row) => row.code), journal, recoveredRack:journal.recoveredRack });
        }
        stage='pre-action mass balance';
        run07.assertPreActionBalances({ source: ingress.balance,
          target: await apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[1].code)}`) },
        run07.sealBinding({
          format: run07.BINDING_FORMAT, formatVersion: run07.BINDING_VERSION, runId: 'RUN-07', status: 'SEALED',
          testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY', executionKey: scenario.executionKey,
          namespace: scenario.fixtureNamespace, fixtureNamespace: scenario.fixtureNamespace, fixtureId: scenario.fixtureNamespace,
          chainFileSha256: chain.fileSha256,
          measurementContractSha256: require('./run07-measurement-contract.v5.cjs').measurementContractSha256(chain),
          target: { ...prepared.target, instanceId: expectedInstanceId },
          baseline: { historicalRowCount: 187, historicalSha256: run07.HISTORICAL_BASELINE_SHA256,
            operationalSealStatus: 'SEALED', operationalSealFileSha256: chain.document.priorOperatingSeal.fileSha256,
            fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 },
          fixtureReferences: { materialIds: scenario.references.materialIds.map(Number) },
          references: { shiftSessionId: Number(prepared.session.id), extruderId: Number(scenario.extruderId),
            initialFormula: { id: Number(scenario.source.formulaId), ptiProductId: Number(scenario.source.ptiProductId), code: scenario.source.formulaCode,
              ptiCode: scenario.source.ptiCode, color: scenario.source.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true,
              compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
            targetFormula: { id: Number(scenario.target.formulaId), ptiProductId: Number(scenario.target.ptiProductId), code: scenario.target.formulaCode,
              ptiCode: scenario.target.ptiCode, color: scenario.target.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true,
              compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
            activeQueue: { id: Number(sourceMix.row.id), formulaId: Number(sourceMix.row.formula_id), qr: containerBatch.tokens[0].code,
              status: sourceMix.row.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
              qrCodeId: Number(containerBatch.tokens[0].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code,
              qrBatchNotes: containerBatch.batch.notes },
            waitingQueue: { id: Number(targetMix.row.id), formulaId: Number(targetMix.row.formula_id), qr: containerBatch.tokens[1].code,
              status: targetMix.row.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
              qrCodeId: Number(containerBatch.tokens[1].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code,
              qrBatchNotes: containerBatch.batch.notes },
          },
          changeover: { sourceSnapshotVerified: true, sourceProduction: scenario.syntheticMeasurementContract.sourceProduction,
            measurements: { provenance: scenario.syntheticMeasurementContract.provenance, scaleReference: scenario.syntheticMeasurementContract.scaleReference,
              measuredAt: scenario.syntheticMeasurementContract.measuredAt, purgeWeightKg: scenario.syntheticMeasurementContract.purgeWeightKg,
              purgePercentage: scenario.syntheticMeasurementContract.purgePercentage,
              purgePercentageDenominatorKg: scenario.syntheticMeasurementContract.purgePercentageDenominatorKg,
              remnantWeightKg: scenario.syntheticMeasurementContract.remnantWeightKg,
              activeRemainderKg: scenario.syntheticMeasurementContract.activeRemainderKg,
              remainingMixDisposition: scenario.syntheticMeasurementContract.remainingMixDisposition },
            massBalance: { inputKg: 250, goodOutputKg: 180, productionScrapKg: 10, remainingKg: 60, reconciled: true } },
        }),
        { baseline: { operationalSealStatus: 'SEALED', operationalSealFileSha256: chain.document.priorOperatingSeal.fileSha256,
            fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 },
          historical: { totalMasterRows: 187, globalMasterDataSha256: run07.HISTORICAL_BASELINE_SHA256 } });

        stage='binding live readbacks';
        const [liveSourceBalance, liveTargetBalance, latestQueues, latestQrBatches] = await Promise.all([
          apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[0].code)}`),
          apiGet(processPage, `/api/extrusion/mass-balance/${encodeURIComponent(containerBatch.tokens[1].code)}`),
          apiGet(processPage, '/api/extrusion/queue'),
          apiGet(processPage, '/api/qr/batches?limit=500'),
        ]);
        stage='binding readbacks';
        const verified = provisioner.assertProvisionedReadbacks({ targetHealthResponse:prepared.targetHealthResponse, chain,
          session: prepared.session, supervisor: prepared.supervisorMe, queueGroups: records(latestQueues), qrBatches: records(latestQrBatches),
          sourceMassBalance: liveSourceBalance, targetMassBalance: liveTargetBalance, expectedInstanceId });
        run07.assertPreActionBalances({ source: liveSourceBalance, target: liveTargetBalance },
          run07.sealBinding({
            format: run07.BINDING_FORMAT, formatVersion: run07.BINDING_VERSION, runId: 'RUN-07', status: 'SEALED',
            testOnly: true, fixtureClass: 'TEST_ONLY', marker: 'TEST_ONLY', executionKey: scenario.executionKey,
            namespace: scenario.fixtureNamespace, fixtureNamespace: scenario.fixtureNamespace, fixtureId: scenario.fixtureNamespace,
            chainFileSha256: chain.fileSha256,
          measurementContractSha256: require('./run07-measurement-contract.v5.cjs').measurementContractSha256(chain), target: { ...prepared.target, instanceId: expectedInstanceId },
            baseline: { historicalRowCount: 187, historicalSha256: run07.HISTORICAL_BASELINE_SHA256,
              operationalSealStatus: 'SEALED', operationalSealFileSha256: chain.document.priorOperatingSeal.fileSha256,
              fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 },
            fixtureReferences: { materialIds: scenario.references.materialIds.map(Number) },
            references: { shiftSessionId: Number(prepared.session.id), extruderId: Number(scenario.extruderId),
              initialFormula: { id: Number(scenario.source.formulaId), ptiProductId: Number(scenario.source.ptiProductId), code: scenario.source.formulaCode,
                ptiCode: scenario.source.ptiCode, color: scenario.source.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true, compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
              targetFormula: { id: Number(scenario.target.formulaId), ptiProductId: Number(scenario.target.ptiProductId), code: scenario.target.formulaCode,
                ptiCode: scenario.target.ptiCode, color: scenario.target.color, batchSizeKg: 250, containerCount: 1, testOnly: true, active: true, compatibleWithExtruder: true, fixtureNamespace: scenario.fixtureNamespace },
              activeQueue: { id: Number(verified.pair.source.id), formulaId: Number(verified.pair.source.formula_id), qr: containerBatch.tokens[0].code,
                status: verified.pair.source.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
                qrCodeId: Number(containerBatch.tokens[0].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code, qrBatchNotes: containerBatch.batch.notes },
              waitingQueue: { id: Number(verified.pair.target.id), formulaId: Number(verified.pair.target.formula_id), qr: containerBatch.tokens[1].code,
                status: verified.pair.target.status, testOnly: true, fixtureNamespace: scenario.fixtureNamespace,
                qrCodeId: Number(containerBatch.tokens[1].id), qrBatchId: Number(containerBatch.batch.id), qrBatchCode: containerBatch.batch.batch_code, qrBatchNotes: containerBatch.batch.notes },
            },
            changeover: { sourceSnapshotVerified: true, sourceProduction: scenario.syntheticMeasurementContract.sourceProduction,
              measurements: { provenance: scenario.syntheticMeasurementContract.provenance, scaleReference: scenario.syntheticMeasurementContract.scaleReference,
                measuredAt: scenario.syntheticMeasurementContract.measuredAt, purgeWeightKg: scenario.syntheticMeasurementContract.purgeWeightKg,
                purgePercentage: scenario.syntheticMeasurementContract.purgePercentage, purgePercentageDenominatorKg: scenario.syntheticMeasurementContract.purgePercentageDenominatorKg,
                remnantWeightKg: scenario.syntheticMeasurementContract.remnantWeightKg, activeRemainderKg: scenario.syntheticMeasurementContract.activeRemainderKg,
                remainingMixDisposition: scenario.syntheticMeasurementContract.remainingMixDisposition },
              massBalance: { inputKg: 250, goodOutputKg: 180, productionScrapKg: 10, remainingKg: 60, reconciled: true } },
          }),
        );

        stage='binding validation';
        const binding = provisioner.buildBinding({ verified, chain, operatingSeal });
        if (READ_ONLY) {
          run07.assertBinding(binding,expectedInstanceId,chain,operatingSeal);
          await industrialGlobalSetup();
          let bindingSha256=null;
          if (SEAL_READBACK) {
            const finalChain=extensionV3.readAndVerifyExtensionChainV3({localDataDir:LOCAL,expectedInstanceId});
            const finalOperatingSeal=extensionV5.readV5({localDataDir:LOCAL,expectedInstanceId});
            if (finalChain.fileSha256!==chain.fileSha256 || finalChain.chainVersion!==3 || finalOperatingSeal.fileSha256!==operatingSeal.fileSha256)
              fail('RUN07_V3_CHAIN_CHANGED','Protected baseline changed before binding sealing.');
            run07.assertBinding(binding,expectedInstanceId,finalChain,finalOperatingSeal);
            const destination=provisioner.assertBindingDestination({storeDirectory:STORE,candidateFile:BINDING_FILE,workspaceRoot:WORKSPACE_ROOT});
            bindingSha256=provisioner.writeBindingOnce(destination,binding);
          }
          await testInfo.attach('run07-readonly-validation.json',{body:Buffer.from(JSON.stringify({
            status:bindingSha256 ? 'READBACK_VALIDATED_BINDING_SEALED' : 'READBACK_VALIDATED_NO_BINDING_WRITTEN',
            bindingSha256,sessionAuthenticationUpdated:true,
            sourceQueueId:Number(verified.pair.source.id),targetQueueId:Number(verified.pair.target.id),
            guards:60,bindingPayloadSha256:binding.artifactSeal.payloadSha256
          },null,2)),contentType:'application/json'});
          return;
        }
        const destination = provisioner.assertBindingDestination({ storeDirectory: STORE, candidateFile: BINDING_FILE, workspaceRoot: WORKSPACE_ROOT });
        const bindingSha256 = provisioner.writeBindingOnce(destination, binding);
        const finalChain = extensionV3.readAndVerifyExtensionChainV3({ localDataDir: LOCAL, expectedInstanceId });
        if (finalChain.fileSha256 !== chain.fileSha256 || finalChain.chainVersion !== 3) fail('RUN07_V3_CHAIN_CHANGED', 'Protected v3 extension changed during UI fixture preparation.');
        await industrialGlobalSetup();
        journal({ event: 'RUN07_PREPARED_AND_BOUND', bindingFile: path.basename(BINDING_FILE), bindingSha256,
          sourceQueueId: Number(verified.pair.source.id), targetQueueId: Number(verified.pair.target.id),
          sourceRemainingKg: Number(liveSourceBalance.remaining_mixture_kg), targetRemainingKg: Number(liveTargetBalance.remaining_mixture_kg),
          guardsAfter: 60, fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256 });
        await testInfo.attach('run07-preparation-summary.v5.json', { body: Buffer.from(JSON.stringify({
          status: 'PREPARED_BINDING_SEALED', target: { database: prepared.target.database, host: prepared.target.host, port: prepared.target.port, instanceId: expectedInstanceId },
          extensionFileSha256: chain.fileSha256, bindingFileSha256: bindingSha256, journalFile: path.basename(journalFile),
          run07Namespace: scenario.fixtureNamespace, shiftSessionId: Number(prepared.session.id),
          qrBatches: { materials: Number(materialBatch.batch.id), containers: Number(containerBatch.batch.id), racks: Number(rackBatch.batch.id) },
          receipts: receiptRefs.map((row) => ({ materialId: row.materialId, lotId: Number(row.lot.id), quantityKg: row.quantity, unitId: row.unitId })),
          queues: { source: { id: Number(verified.pair.source.id), qr: verified.pair.source.consumption_order_qr_id, status: verified.pair.source.status },
            target: { id: Number(verified.pair.target.id), qr: verified.pair.target.consumption_order_qr_id, status: verified.pair.target.status } },
          sourceMassBalance: liveSourceBalance, targetMassBalance: liveTargetBalance,
          sourceProduction: { productionEntryIds: ingress.productionEntries.map((row) => Number(row.id)), rackIds: ingress.racks.map((row) => Number(row.id)),
            totalNetKg: Number(liveSourceBalance.good_output_kg), totalEstimatedScrapKg: Number(liveSourceBalance.total_scrap_kg),
            remainingKg: Number(liveSourceBalance.remaining_mixture_kg), scrapId: Number(ingress.scrap.id), physicalEvidence: false },
          guards: { before: 60, after: 60 }, fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256,
        }, null, 2)), contentType: 'application/json' });
        run07.assertBinding(binding, expectedInstanceId, chain, operatingSeal);
      } finally {
        await adminContext.close();
        await processContext.close();
        await stockContext.close();
      }
    } catch (error) {
      if (READ_ONLY) throw readOnlyGate.safeFailure(error,stage);
      throw error;
    } finally {
      releaseWriteLock();
    }
  });
});

module.exports = { buildRecipe, mapReceiptQuantities, assertAuthMe, assertQrNamespaceFresh };
