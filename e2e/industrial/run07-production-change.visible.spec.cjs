'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, readField, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const run07 = require('./run07-production-change.visible.v1.cjs');

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const localDataDir = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const industrialStore = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
const workspaceRoot = path.resolve(__dirname, '../..');
const actorFile = path.join(industrialStore, 'industrial-accounts.env');
const bindingFile = path.resolve(process.env.TRACEFLOW_RUN07_BINDING_FILE || path.join(industrialStore, 'run07-production-change-binding.v1.json'));

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function protectedRead(file, label) {
  try {
    const realRoot = fs.realpathSync(industrialStore);
    const stat = fs.lstatSync(file);
    const realFile = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(realRoot, realFile) ||
        isInside(fs.realpathSync(workspaceRoot), realFile)) throw new Error('protected-path-check-failed');
    return fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    throw new Error(`${label} is unavailable or outside the protected local TraceFlow store; no scenario operation was attempted.`);
  }
}

function loadBinding(expectedInstanceId) {
  let document;
  try { document = JSON.parse(protectedRead(bindingFile, 'Protected RUN-07 TEST_ONLY binding')); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('RUN-07 protected binding is not valid JSON; no scenario operation was attempted.');
    throw error;
  }
  return run07.assertBinding(document, expectedInstanceId);
}

function loadSupervisorAccount() {
  const accounts = parseProfileAccounts(protectedRead(actorFile, 'Protected TEST_ONLY Extrusion accounts'));
  const matches = accounts.filter((account) => roleCode(account.role) === 'SUPERVISOR_EXTRUSION' &&
    areaCode(account.area) === 'EXTRUSION' && /^qa_release_/i.test(account.username || '') && account.password);
  if (matches.length !== 1) throw new Error('RUN-07 requires exactly one protected TEST_ONLY Extrusion supervisor account; no UI operation was attempted.');
  return matches[0];
}

async function preflightTarget(page) {
  if (new URL(UI_ORIGIN).origin !== UI_ORIGIN || new URL(API_ORIGIN).origin !== API_ORIGIN) {
    throw new Error('RUN-07 UI/API origins differ from the authorized loopback endpoints.');
  }
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const response = await page.request.get(`${API_ORIGIN}/api/health/test-target`);
  const body = await response.json().catch(() => null);
  const target = assertIndustrialTargetResponse(response.status(), body, expectedInstanceId);
  return { expectedInstanceId, target };
}

async function loginVisible(page, account) {
  await page.goto(`${UI_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByRole('textbox', { name: 'Contraseña' }).fill(account.password);
  const loginResponse = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginResponse;
  if (response.status() !== 200) throw new Error(`Protected RUN-07 login failed with HTTP ${response.status()}; credentials were not exposed.`);
  const body = await response.json().catch(() => null);
  const user = body?.data?.user || body?.user;
  const role = String(user?.role?.code || user?.role?.name || user?.role || '').toUpperCase();
  const area = String(user?.area?.code || user?.role?.area?.code || '').toUpperCase();
  if (!user || role !== 'SUPERVISOR_EXTRUSION' || area !== 'EXTRUSION') {
    throw new Error('RUN-07 authenticated identity is outside the protected Extrusion supervisor role/area.');
  }
}

function responseData(body) {
  return body?.data?.data ?? body?.data ?? body;
}

function findQueueGroups(body) {
  const data = responseData(body);
  return Array.isArray(data) ? data : [];
}

function findBoundQueues(groups, binding) {
  const refs = binding.references;
  const group = groups.find((row) => Number(row?.machine?.id) === Number(refs.extruderId));
  const active = group?.active;
  const waiting = Array.isArray(group?.waiting) ? group.waiting.find((row) => Number(row?.id) === Number(refs.waitingQueue.id)) : null;
  if (!group || Number(active?.id) !== Number(refs.activeQueue.id) || Number(active?.formula_id) !== Number(refs.initialFormula.id) ||
      Number(waiting?.formula_id) !== Number(refs.targetFormula.id) ||
      String(active?.consumption_order_qr_id || '') !== refs.activeQueue.qr ||
      String(waiting?.consumption_order_qr_id || '') !== refs.waitingQueue.qr) {
    throw new Error('RUN-07 persisted queue readback differs from the sealed fixture binding; no scenario action was attempted.');
  }
  return { group, active, waiting };
}

function queueScopedActionSnapshot({ group, waiting }) {
  return {
    allowed_actions: waiting?.allowed_actions ?? group?.allowed_actions,
    actionContract: waiting?.actionContract ?? group?.actionContract,
  };
}

test('RUN-07 visible policy preflight: reads only and blocks without a route-bound allowed_actions capability', async ({ page }, testInfo) => {
  const { expectedInstanceId, target } = await preflightTarget(page);
  const binding = loadBinding(expectedInstanceId);
  const account = loadSupervisorAccount();
  await loginVisible(page, account);

  let switchPostCount = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).origin === API_ORIGIN &&
        new URL(request.url()).pathname === run07.ACTION_API_PATH) switchPostCount += 1;
  });
  const queueResponsePromise = page.waitForResponse((response) => response.request().method() === 'GET' &&
    new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === '/api/extrusion/queue');
  await page.goto(`${UI_ORIGIN}/extrusion/board`, { waitUntil: 'domcontentloaded' });
  const queueResponse = await queueResponsePromise;
  if (queueResponse.status() !== 200) throw new Error(`RUN-07 persisted queue readback returned HTTP ${queueResponse.status()}.`);
  const { group, active, waiting } = findBoundQueues(findQueueGroups(await queueResponse.json()), binding);

  const queueCard = page.locator('article').filter({ hasText: binding.references.waitingQueue.qr }).first();
  await expect(queueCard).toBeVisible();
  const visibleControl = queueCard.getByRole('button', { name: 'Priorizar / Activar', exact: true });
  await expect(visibleControl).toBeVisible();

  const actionGate = run07.inspectAllowedActionContract(queueScopedActionSnapshot({ group, waiting }));
  await testInfo.attach('run07-read-only-preflight.json', {
    body: Buffer.from(JSON.stringify({
      format: 'traceflow-run07-visible-policy-observation',
      formatVersion: 1,
      status: actionGate.valid ? 'BLOCKED_REVIEW_REQUIRED' : 'BLOCKED',
      runId: run07.RUN_ID,
      fixtureId: binding.fixtureId,
      target: { database: target.database, host: target.host, port: target.port, instanceId: expectedInstanceId },
      queueReadback: {
        extruderId: group.machine.id,
        active: { id: active.id, qr: active.consumption_order_qr_id, formulaId: active.formula_id, status: active.status },
        waiting: { id: waiting.id, qr: waiting.consumption_order_qr_id, formulaId: waiting.formula_id, status: waiting.status },
      },
      visibleControl: { label: 'Priorizar / Activar', visible: true },
      actionGate,
      switchPostCount,
      writesAttempted: false,
    }, null, 2), 'utf8'),
    contentType: 'application/json',
  });

  expect(switchPostCount).toBe(0);
  if (!actionGate.valid) test.skip(true, actionGate.reason);
  test.skip(true, 'RUN-07 remains read-only in this deliverable; a reviewed UI action adapter and post-change evidence binding are required before any mutation.');
});
