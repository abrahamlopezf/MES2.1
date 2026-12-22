'use strict';

// RUN-06 transfers one already-prepared TEST_ONLY mixture between compatible
// extruders through the operator UI. Reads are used only for target/readback
// verification; the transfer mutation is submitted by the visible UI form.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { readField, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { FIXTURE_MARKER } = require('../../backend/src/scripts/qa-industrial-admin/industrial-run-fixtures.v1');

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const INDUSTRIAL_STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const BINDINGS_FILE = path.resolve(process.env.TRACEFLOW_QA_RUN_BINDINGS_FILE || path.join(INDUSTRIAL_STORE, 'industrial-run-bindings.v1.json'));
const ACTORS_FILE = path.join(INDUSTRIAL_STORE, 'industrial-accounts.env');
const WRITE_ENABLED = process.env.TRACEFLOW_RUN06_EXECUTE === '1';
const SERIALIZATION_ACK = process.env.TRACEFLOW_INDUSTRIAL_SERIALIZED_RUN === 'RUN-06';

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readProtectedText(file, allowedRoot, label) {
  try {
    const root = fs.realpathSync(allowedRoot);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, realFile)) throw new Error('path check failed');
    return fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    throw new Error(`${label} is unavailable or outside the protected local TraceFlow store; no transfer was attempted.`);
  }
}

function unwrap(body) {
  return body?.data?.data ?? body?.data ?? body;
}

async function readJson(page, route) {
  const url = new URL(route, API_ORIGIN);
  if (url.origin !== API_ORIGIN || !url.pathname.startsWith('/api/')) throw new Error('RUN-06 readback GET escaped the authorized loopback API.');
  const result = await page.evaluate(async (targetUrl) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(targetUrl, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, url.toString());
  if (result.status !== 200) throw new Error(`Read-only preflight GET ${route} failed with HTTP ${result.status}.`);
  return unwrap(result.body);
}

function flattenObjects(root, output = [], seen = new Set()) {
  if (!root || typeof root !== 'object' || seen.has(root)) return output;
  seen.add(root);
  if (!Array.isArray(root)) output.push(root);
  for (const child of Array.isArray(root) ? root : Object.values(root)) flattenObjects(child, output, seen);
  return output;
}

function getQueueGroups(payload) {
  if (!Array.isArray(payload)) throw new Error('The live queue readback is not an array; no transfer was attempted.');
  return payload;
}

function locateQueue(groups, qr) {
  const matches = [];
  for (const group of groups) {
    const machine = group?.machine;
    for (const status of ['active', 'paused', 'waiting']) {
      for (const queue of Array.isArray(group?.[status]) ? group[status] : []) {
        if (String(queue?.consumption_order_qr_id || '').trim().toUpperCase() === String(qr).trim().toUpperCase()) {
          matches.push({ group, machine, queue });
        }
      }
    }
  }
  if (matches.length !== 1) throw new Error(`RUN-06 requires exactly one live queue row for its protected TEST_ONLY QR; found ${matches.length}.`);
  return matches[0];
}

function loadRun06Binding(expectedInstanceId) {
  let doc;
  try { doc = JSON.parse(readProtectedText(BINDINGS_FILE, INDUSTRIAL_STORE, 'RUN-06 TEST_ONLY binding')); }
  catch (error) {
    if (String(error?.message || '').includes('RUN-06 TEST_ONLY')) throw error;
    throw new Error('RUN-06 protected TEST_ONLY binding is not valid JSON; no transfer was attempted.');
  }
  if (doc?.formatVersion !== 1 || doc?.testOnly !== true || doc?.marker !== FIXTURE_MARKER ||
      doc?.targetDatabase !== 'sistema_enterprise_qa_industrial_disposable' || doc?.instanceId !== expectedInstanceId) {
    throw new Error('RUN-06 binding is not sealed to the authorized industrial TEST_ONLY instance; no transfer was attempted.');
  }
  const binding = doc.runs?.['RUN-06'];
  const executionKey = String(binding?.executionKey || '').toUpperCase();
  const refs = binding?.references;
  const namespace = `TFQA-ORCH-V1-RUN06-${executionKey}`;
  if (!binding || binding.testOnly !== true || binding.marker !== FIXTURE_MARKER ||
      !/^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/.test(executionKey) ||
      binding.namespace !== namespace || !refs || typeof refs !== 'object') {
    throw new Error('RUN-06 protected execution-key binding is missing or malformed; no transfer was attempted.');
  }
  const required = ['mixtureQr', 'queueId', 'sourceExtruderId', 'destinationExtruderId', 'preparationId', 'formulaId', 'formulaCode', 'sourceExtruderCode', 'destinationExtruderCode'];
  const missing = required.filter((key) => refs[key] == null || refs[key] === '');
  if (missing.length) throw new Error(`RUN-06 seeder binding missing: ${missing.join(', ')}; no transfer was attempted.`);
  const numeric = ['queueId', 'sourceExtruderId', 'destinationExtruderId', 'preparationId', 'formulaId'];
  for (const field of numeric) {
    if (!Number.isSafeInteger(Number(refs[field])) || Number(refs[field]) <= 0) {
      throw new Error(`RUN-06 seeder binding invalid: references.${field} must be a persisted positive ID; no transfer was attempted.`);
    }
  }
  if (Number(refs.sourceExtruderId) === Number(refs.destinationExtruderId)) {
    throw new Error('RUN-06 source and destination extruder bindings must differ; no transfer was attempted.');
  }
  if (!String(refs.formulaCode).toUpperCase().startsWith('F-EXT-CUSTOM-TESTONLY-RUN06C-') ||
      String(refs.sourceExtruderCode).toUpperCase() !== 'EXT-02' || String(refs.destinationExtruderCode).toUpperCase() !== 'EXT-04') {
    throw new Error('RUN-06 requires the v2 formula C compatibility fixture from EXT-02 to EXT-04; no transfer was attempted.');
  }
  if (!String(refs.mixtureQr).startsWith(`${namespace}-`)) {
    throw new Error('RUN-06 mixture QR is outside its TEST_ONLY namespace; no transfer was attempted.');
  }
  return Object.freeze({ ...binding, executionKey, namespace, references: Object.freeze({ ...refs }) });
}

function loadExtrusionSupervisor() {
  const accounts = readProtectedText(ACTORS_FILE, INDUSTRIAL_STORE, 'RUN-06 protected actor credentials')
    .split(/\n\s*\n/).filter((block) => block.trim()).map((block) => ({
      username: readField(block, 'username'),
      password: readField(block, 'password'),
      role: roleCode(readField(block, 'role')),
      area: areaCode(readField(block, 'area')),
    })).filter((account) => account.username && account.password);
  const candidates = accounts.filter((account) => account.role === 'SUPERVISOR_EXTRUSION' &&
    account.area === 'EXTRUSION' && /^qa_release_/i.test(account.username));
  if (candidates.length !== 1) throw new Error('RUN-06 protected TEST_ONLY Extrusion supervisor is missing or ambiguous; no transfer was attempted.');
  return candidates[0];
}

async function loginVisible(page, account) {
  await page.goto(`${UI_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByRole('textbox', { name: 'Contraseña' }).fill(account.password);
  const loginResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginResponsePromise;
  if (response.status() !== 200) throw new Error(`RUN-06 visible TEST_ONLY login failed with HTTP ${response.status()}; credentials were not exposed.`);
  const body = await response.json().catch(() => null);
  const user = body?.data?.user || body?.user;
  if (String(user?.role?.code || user?.role?.name || user?.role || '').toUpperCase() !== 'SUPERVISOR_EXTRUSION' || !user?.id) {
    throw new Error('RUN-06 authenticated user does not match the protected Extrusion supervisor role.');
  }
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  return user;
}

function assertTransferableQueue(binding, live) {
  const refs = binding.references;
  const queue = live.queue;
  const contract = queue.transferActionContract;
  if (Number(queue.id) !== Number(refs.queueId) || Number(live.machine?.id) !== Number(refs.sourceExtruderId) ||
      Number(queue.formula_id) !== Number(refs.formulaId) || String(queue.formula?.code || '').toUpperCase() !== String(refs.formulaCode).toUpperCase() ||
      String(queue.formula?.extruder_assignment_mode || '').toUpperCase() !== 'FIXED' ||
      !Array.isArray(queue.formula?.allowed_extruders) || !queue.formula.allowed_extruders.map(Number).includes(Number(refs.destinationExtruderId)) ||
      String(queue.status).toUpperCase() !== 'EN_ESPERA' || Number(queue.production_count || 0) !== 0 ||
      Number(queue.container_remaining_quantity_kg) <= 0 || queue.last_transfer != null ||
      !Array.isArray(queue.allowed_actions) || !queue.allowed_actions.includes('TRANSFER_CONTAINER') ||
      contract?.verified !== true || contract?.route !== 'POST /queue/transfer-container' ||
      contract?.allowedAction !== 'TRANSFER_CONTAINER' || Number(contract?.shiftSessionId) <= 0) {
    throw new Error('RUN-06 live queue does not prove unused positive TEST_ONLY balance and backend allowed_actions for POST /queue/transfer-container.');
  }
  return Number(queue.container_remaining_quantity_kg);
}

test.describe('RUN-06 · visible transfer UI · TEST_ONLY', () => {
  test.skip(!WRITE_ENABLED, 'RUN-06 visible writes are opt-in; root must review, serialize, and set TRACEFLOW_RUN06_EXECUTE=1.');

  test('transfers one prepared queued mixture and proves custody, balance and genealogy', async ({ page }) => {
    test.setTimeout(180000);
    if (!SERIALIZATION_ACK) throw new Error('RUN-06 write gate: set TRACEFLOW_INDUSTRIAL_SERIALIZED_RUN=RUN-06 only after the orchestrator confirms there is no other QA writer.');
    if (new URL(UI_ORIGIN).origin !== UI_ORIGIN || new URL(API_ORIGIN).origin !== API_ORIGIN) {
      throw new Error('RUN-06 origins must be the exact authorized local UI and backend loopback endpoints.');
    }

    // This independently rechecks the pinned baseline, active guards, ACL/HBA
    // identity and live operational fingerprint in a read-only transaction.
    await industrialGlobalSetup();
    const expectedInstanceId = readIndustrialExpectedInstanceId();
    const healthResponse = await page.request.get(`${API_ORIGIN}/api/health/test-target`);
    const healthBody = await healthResponse.json().catch(() => null);
    assertIndustrialTargetResponse(healthResponse.status(), healthBody, expectedInstanceId);

    const binding = loadRun06Binding(expectedInstanceId);
    const account = loadExtrusionSupervisor();
    const user = await loginVisible(page, account);
    const shift = await readJson(page, '/api/extrusion/shifts/session/active');
    if (!shift || String(shift.status).toUpperCase() !== 'ABIERTO' || Number(shift.id) <= 0 ||
        (shift.supervisor_id != null && Number(shift.supervisor_id) !== Number(user.id)) || shift.handoff_ready_at) {
      throw new Error('RUN-06 requires a current, open Extrusion shift owned by this supervisor and with no pending handoff; no transfer was attempted.');
    }
    if (Number(binding.references.preparationId) <= 0) throw new Error('RUN-06 preparation genealogy binding is invalid; no transfer was attempted.');

    const queuePayload = getQueueGroups(await readJson(page, '/api/extrusion/queue'));
    const before = locateQueue(queuePayload, binding.references.mixtureQr);
    const balanceBefore = assertTransferableQueue(binding, before);
    if (Number(before.queue.process_preparation_id || before.queue.preparation?.id) !== Number(binding.references.preparationId)) {
      throw new Error('RUN-06 live queue is not linked to the bound TEST_ONLY process preparation; no transfer was attempted.');
    }
    const sourceMachine = before.machine;
    const destinationGroup = queuePayload.find((group) => Number(group?.machine?.id) === Number(binding.references.destinationExtruderId));
    if (!sourceMachine || String(sourceMachine.code).toUpperCase() !== String(binding.references.sourceExtruderCode).toUpperCase() ||
        sourceMachine.status !== 'ACTIVE' || sourceMachine.is_active !== true ||
        !destinationGroup?.machine || destinationGroup.machine.status !== 'ACTIVE' || destinationGroup.machine.is_active !== true ||
        String(destinationGroup.machine.code).toUpperCase() !== String(binding.references.destinationExtruderCode).toUpperCase() ||
        Number(destinationGroup.machine.id) === Number(sourceMachine.id)) {
      throw new Error('RUN-06 source/destination machine readbacks are not distinct and active; no transfer was attempted.');
    }
    const activityParams = new URLSearchParams({ shift_date: String(shift.shift_date).slice(0, 10), shift_code: String(shift.shift_code), extruder_id: String(sourceMachine.id), shift_session_id: String(shift.id) });
    const activityBefore = await readJson(page, `/api/extrusion/shifts/activity?${activityParams}`);
    const priorForFixture = (activityBefore?.mixture_transfers || []).filter((row) =>
      String(row?.mixture_qr || '').toUpperCase() === String(binding.references.mixtureQr).toUpperCase());
    if (priorForFixture.length) throw new Error('RUN-06 fixture already has a transfer event in this shift; refusing a duplicate mutation.');

    // Show the real board and recheck its action gate before interacting.
    await page.goto(`${UI_ORIGIN}/extrusion/board`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Tablero de Control de Extrusión' })).toBeVisible();
    const machineTab = page.getByRole('button', { name: new RegExp(sourceMachine.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first();
    await machineTab.click();
    const card = page.locator('article').filter({ hasText: binding.references.mixtureQr }).first();
    await expect(card).toBeVisible();
    const transferButton = card.getByRole('button', { name: 'Transferir a otra extrusora', exact: true });
    await expect(transferButton).toBeEnabled();
    await transferButton.click();
    await expect(page.getByRole('heading', { name: 'Transferir contenedor de mezcla' })).toBeVisible();
    const targetSelector = page.locator('#mix-transfer-target');
    const targetOption = targetSelector.locator(`option[value="${Number(binding.references.destinationExtruderId)}"]`);
    if (!(await targetOption.count())) throw new Error('RUN-06 UI compatibility filter excludes the bound destination; no transfer was submitted.');
    await targetSelector.selectOption(String(Number(binding.references.destinationExtruderId)));
    await page.locator('#mix-transfer-qr').fill(binding.references.mixtureQr);
    await page.locator('#mix-transfer-notes').fill(`[${FIXTURE_MARKER}:${binding.namespace}] RUN-06 TEST_ONLY custody transfer`);

    const postPromise = page.waitForResponse((response) => response.request().method() === 'POST' &&
      new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/extrusion/queue/transfer-container');
    await page.getByRole('button', { name: 'Confirmar traslado', exact: true }).click();
    const postResponse = await postPromise;
    if (postResponse.status() < 200 || postResponse.status() >= 300) {
      throw new Error(`RUN-06 transfer endpoint returned HTTP ${postResponse.status()}; inspect the persisted state before any retry.`);
    }
    const transferBody = unwrap(await postResponse.json().catch(() => null));
    const immediateTransfer = flattenObjects(transferBody).find((row) =>
      String(row?.mixture_qr || row?.mixtureQr || '').toUpperCase() === String(binding.references.mixtureQr).toUpperCase());
    if (immediateTransfer && Number(immediateTransfer.balance_kg ?? immediateTransfer.balanceKg) !== balanceBefore) {
      throw new Error('RUN-06 response reported a changed mixture balance; do not retry automatically.');
    }

    const [queueAfter, activityAfter, genealogy] = await Promise.all([
      readJson(page, '/api/extrusion/queue'),
      readJson(page, `/api/extrusion/shifts/activity?${activityParams}`),
      readJson(page, `/api/traceability/scan/${encodeURIComponent(binding.references.mixtureQr)}`),
    ]);
    const after = locateQueue(getQueueGroups(queueAfter), binding.references.mixtureQr);
    const transfers = (activityAfter?.mixture_transfers || []).filter((row) =>
      String(row?.mixture_qr || '').toUpperCase() === String(binding.references.mixtureQr).toUpperCase());
    if (Number(after.machine?.id) !== Number(binding.references.destinationExtruderId) ||
        String(after.queue.status).toUpperCase() !== 'EN_ESPERA' ||
        Number(after.queue.container_remaining_quantity_kg) !== balanceBefore ||
        Number(after.queue.last_transfer?.from_extruder_id) !== Number(binding.references.sourceExtruderId) ||
        Number(after.queue.last_transfer?.to_extruder_id) !== Number(binding.references.destinationExtruderId) ||
        transfers.length !== 1 || Number(transfers[0].queue_id) !== Number(binding.references.queueId) ||
        Number(transfers[0].preparation_id) !== Number(binding.references.preparationId) ||
        Number(transfers[0].from_extruder_id) !== Number(binding.references.sourceExtruderId) ||
        Number(transfers[0].to_extruder_id) !== Number(binding.references.destinationExtruderId) ||
        Number(transfers[0].balance_kg) !== balanceBefore ||
        !transfers[0].transferred_at || !Number.isFinite(Date.parse(transfers[0].transferred_at)) ||
        Number(transfers[0].transferred_by) !== Number(user.id)) {
      throw new Error('RUN-06 persisted custody event, destination queue, actor or unchanged balance did not reconcile; do not retry automatically.');
    }
    const traceText = JSON.stringify(genealogy || {});
    if (!traceText.includes(binding.references.mixtureQr) || !traceText.includes(String(binding.references.preparationId))) {
      throw new Error('RUN-06 genealogy readback does not retain both the mixture QR and its prepared-process reference.');
    }
    await industrialGlobalSetup();
  });
});
