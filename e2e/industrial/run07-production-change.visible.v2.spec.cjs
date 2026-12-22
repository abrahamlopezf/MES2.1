'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const extension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const run07 = require('./run07-production-change.visible.v2.cjs');

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const REQUIRED_LOCAL_APP_DATA = 'C:\\Users\\maicr\\AppData\\Local';
const localDataDir = process.env.LOCALAPPDATA || '';
const industrialStore = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
const workspaceRoot = path.resolve(__dirname, '../..');
const actorFile = path.join(industrialStore, 'industrial-accounts.env');
const bindingFile = path.resolve(process.env.TRACEFLOW_RUN07_BINDING_FILE || path.join(industrialStore, 'run07-production-change-binding.v2.json'));
const operationLockFile = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function assertAuthorizedLocalAppData() {
  if (path.win32.normalize(localDataDir).toLowerCase() !== path.win32.normalize(REQUIRED_LOCAL_APP_DATA).toLowerCase()) {
    throw new Error('RUN-07 requires LOCALAPPDATA=C:\\Users\\maicr\\AppData\\Local to verify the protected industrial seals; no scenario action was attempted.');
  }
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

function loadV2Chain(expectedInstanceId) {
  const chain = extension.readAndVerifyExtensionChain({ localDataDir, expectedInstanceId });
  if (!chain || chain.chainVersion !== 2 || chain.version !== 2) {
    throw new Error('RUN-07 remains blocked before any scenario action: the protected append-only v2 seal is not present and valid.');
  }
  return chain;
}

function loadBinding(expectedInstanceId, chain) {
  let document;
  try { document = JSON.parse(protectedRead(bindingFile, 'Protected RUN-07 v2 TEST_ONLY binding')); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('RUN-07 protected v2 binding is not valid JSON; no scenario operation was attempted.');
    throw error;
  }
  return run07.assertBinding(document, expectedInstanceId, chain);
}

function loadSupervisorAccount() {
  const accounts = parseProfileAccounts(protectedRead(actorFile, 'Protected TEST_ONLY Extrusion accounts'));
  const matches = accounts.filter((account) => roleCode(account.role) === 'SUPERVISOR_EXTRUSION' &&
    areaCode(account.area) === 'EXTRUSION' && /^qa_release_/i.test(account.username || '') && account.password);
  if (matches.length !== 1) throw new Error('RUN-07 requires exactly one protected TEST_ONLY Extrusion supervisor account; no UI operation was attempted.');
  return matches[0];
}

function acquireOperationLock() {
  const token = `${process.pid}:${crypto.randomUUID()}`;
  let descriptor;
  try { descriptor = fs.openSync(operationLockFile, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another industrial QA write-enabled Playwright session holds the serialization lock; no scenario action was attempted.');
    throw error;
  }
  fs.writeFileSync(descriptor, token, 'utf8');
  fs.fsyncSync(descriptor);
  return () => {
    try {
      fs.closeSync(descriptor);
      if (fs.readFileSync(operationLockFile, 'utf8') === token) fs.unlinkSync(operationLockFile);
    } catch { /* Keep a stale lock fail-closed for the next invocation. */ }
  };
}

function responseData(body) {
  return body?.data?.data ?? body?.data ?? body;
}

async function apiGet(page, pathname, params) {
  const url = new URL(pathname, API_ORIGIN);
  if (url.origin !== API_ORIGIN || !url.pathname.startsWith('/api/')) throw new Error('RUN-07 readback escaped the authorized loopback API.');
  for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, String(value));
  const result = await page.evaluate(async (targetUrl) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(targetUrl, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, url.toString());
  if (result.status !== 200) throw new Error(`RUN-07 readback ${pathname} returned HTTP ${result.status}.`);
  if (!result.body || result.body.success === false) throw new Error(`RUN-07 readback ${pathname} returned an invalid response.`);
  return responseData(result.body);
}

async function preflightTarget(page, expectedInstanceId) {
  if (new URL(UI_ORIGIN).origin !== UI_ORIGIN || new URL(API_ORIGIN).origin !== API_ORIGIN) {
    throw new Error('RUN-07 UI/API origins differ from the authorized loopback endpoints.');
  }
  const response = await page.request.get(`${API_ORIGIN}/api/health/test-target`);
  const body = await response.json().catch(() => null);
  return assertIndustrialTargetResponse(response.status(), body, expectedInstanceId);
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
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
}

function findQueueGroups(data) {
  return Array.isArray(data) ? data : [];
}

function findBoundQueues(groups, binding, chain) {
  const refs = binding.references;
  const group = groups.find((row) => Number(row?.machine?.id) === Number(refs.extruderId));
  const active = group?.active;
  const waiting = Array.isArray(group?.waiting) ? group.waiting.find((row) => Number(row?.id) === Number(refs.waitingQueue.id)) : null;
  const formulas = chain.document.extensionEvidence.fixtureCatalog.formulas;
  const initialFormulaSpec = formulas.find((formula) => formula.suffix === 'A');
  const targetFormulaSpec = formulas.find((formula) => formula.suffix === 'B');
  if (!group || Number(active?.id) !== Number(refs.activeQueue.id) || Number(waiting?.id) !== Number(refs.waitingQueue.id) ||
      Number(active?.formula_id) !== Number(refs.initialFormula.id) || Number(waiting?.formula_id) !== Number(refs.targetFormula.id) ||
      String(active?.consumption_order_qr_id || '') !== refs.activeQueue.qr ||
      String(waiting?.consumption_order_qr_id || '') !== refs.waitingQueue.qr ||
      active?.status !== 'ACTIVA' || waiting?.status !== 'EN_ESPERA' ||
      active?.formula?.code !== initialFormulaSpec?.code || waiting?.formula?.code !== targetFormulaSpec?.code ||
      Number(active?.container_remaining_quantity_kg) !== Number(binding.changeover.measurements.activeRemainderKg) ||
      Number(waiting?.container_remaining_quantity_kg) !== Number(binding.changeover.measurements.purgePercentageDenominatorKg)) {
    throw new Error('RUN-07 pre-action queue readback differs from the sealed v2 TEST_ONLY formula, QR, status, or balance binding.');
  }
  return { group, active, waiting };
}

function queueScopedActionSnapshot({ group, waiting }) {
  return {
    allowed_actions: waiting?.allowed_actions ?? group?.allowed_actions,
    actionContract: waiting?.actionContract ?? group?.actionContract,
  };
}

test('RUN-07 visible changeover executes once and verifies post-commit queue, transition, scrap and fingerprint', async ({ page }, testInfo) => {
  assertAuthorizedLocalAppData();
  const releaseLock = acquireOperationLock();
  let actionDispatchStarted = false;
  let postFingerprintVerified = false;
  let switchPostCount = 0;
  let requestBody = null;
  let actionResponseBody = null;
  try {
    const expectedInstanceId = readIndustrialExpectedInstanceId(localDataDir);
    const chain = loadV2Chain(expectedInstanceId);
    const binding = loadBinding(expectedInstanceId, chain);
    const account = loadSupervisorAccount();

    // The shared setup opens a read-only target connection and checks the live v3
    // fingerprint against the sealed chain before the UI is allowed to dispatch.
    await industrialGlobalSetup();
    const target = await preflightTarget(page, expectedInstanceId);
    await loginVisible(page, account);

    const session = await apiGet(page, '/api/extrusion/shifts/session/active');
    if (!session || session.status !== 'ABIERTO' || Number(session.id) !== Number(binding.references.shiftSessionId)) {
      throw new Error('RUN-07 requires the exact already-open supervisor shift session from the protected binding; the test will not open a shift.');
    }
    const beforeGroups = findQueueGroups(await apiGet(page, '/api/extrusion/queue'));
    const before = findBoundQueues(beforeGroups, binding, chain);
    const [beforeLogs, sourceMassBefore, targetMassBefore] = await Promise.all([
      Promise.all([
      apiGet(page, '/api/extrusion/scrap-logs', { mixture_qr: binding.references.activeQueue.qr }),
      apiGet(page, '/api/extrusion/scrap-logs', { mixture_qr: binding.references.waitingQueue.qr }),
      ]),
      apiGet(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.references.activeQueue.qr)}`),
      apiGet(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.references.waitingQueue.qr)}`),
    ]);
    run07.assertPreActionBalances({ source: sourceMassBefore, target: targetMassBefore }, binding);
    const priorTransitions = beforeLogs.flat().filter((log) =>
      Number(log.transition?.from_queue_id) === Number(binding.references.activeQueue.id) &&
      Number(log.transition?.to_queue_id) === Number(binding.references.waitingQueue.id));
    if (priorTransitions.length) throw new Error('RUN-07 queue pair already has a transition record; collision is fail-closed and no second POST will be sent.');

    let visibleSwitchPosts = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).origin === API_ORIGIN &&
          new URL(request.url()).pathname === run07.ACTION_API_PATH) visibleSwitchPosts += 1;
    });
    await page.goto(`${UI_ORIGIN}/extrusion/board`, { waitUntil: 'domcontentloaded' });
    const queueCard = page.locator('article').filter({ hasText: binding.references.waitingQueue.qr }).first();
    await expect(queueCard).toBeVisible();
    const visibleControl = queueCard.getByRole('button', { name: 'Priorizar / Activar', exact: true });
    await expect(visibleControl).toBeVisible();
    const actionGate = run07.inspectAllowedActionContract(queueScopedActionSnapshot(before));
    if (!actionGate.valid) throw new Error(actionGate.reason);
    const initialVisible = {
      target: { database: target.database, host: target.host, port: target.port, instanceId: expectedInstanceId },
      extension: { chainVersion: chain.chainVersion, fileSha256: chain.fileSha256, namespace: chain.document.fixtureNamespace },
      gates: { fingerprintV3MatchesExtensionBefore: true, activeGuards: 60, serializedWriteLockHeld: true },
      references: { extruderId: binding.references.extruderId, shiftSessionId: session.id,
        activeQueueId: before.active.id, waitingQueueId: before.waiting.id,
        activeQr: before.active.consumption_order_qr_id, waitingQr: before.waiting.consumption_order_qr_id },
      actionGate,
      visibleControl: 'Priorizar / Activar',
      switchPostCount: visibleSwitchPosts,
    };

    await visibleControl.click();
    await page.getByRole('button', { name: /No hay pendientes/ }).click();
    await expect(page.getByLabel('Peso real del purgante (kg) *')).toBeVisible();
    const measurements = binding.changeover.measurements;
    await page.getByLabel('Peso real del purgante (kg) *').fill(String(measurements.purgeWeightKg));
    await page.getByLabel('Proporción estimada de purgante (%) *').fill(String(measurements.purgePercentage));
    await page.getByLabel('Peso real del remanente (kg) *').fill(String(measurements.remnantWeightKg));
    await page.getByText(/Devolver a WIP los contenedores restantes de esta preparación/).click();
    await page.getByLabel('Notas de transición (opcional)').fill(`TEST_ONLY ${binding.namespace}; ${measurements.scaleReference}`);
    await expect(page.getByRole('button', { name: 'Confirmar e Iniciar Nueva Mezcla' })).toBeEnabled();

    const postRequestPromise = page.waitForRequest((request) => request.method() === 'POST' &&
      new URL(request.url()).origin === API_ORIGIN && new URL(request.url()).pathname === run07.ACTION_API_PATH);
    const postResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST' &&
      new URL(response.url()).origin === API_ORIGIN && new URL(response.url()).pathname === run07.ACTION_API_PATH);
    actionDispatchStarted = true;
    await page.getByRole('button', { name: 'Confirmar e Iniciar Nueva Mezcla' }).click();
    const [postRequest, postResponse] = await Promise.all([postRequestPromise, postResponsePromise]);
    switchPostCount = visibleSwitchPosts;
    requestBody = postRequest.postDataJSON();
    run07.assertActionRequest(requestBody, binding);
    if (switchPostCount !== 1 || postResponse.status() !== 200) {
      throw new Error(`RUN-07 expected exactly one successful UI POST; observed ${switchPostCount} request(s) and HTTP ${postResponse.status()}.`);
    }
    actionResponseBody = responseData(await postResponse.json().catch(() => null));
    const transition = actionResponseBody?.transition;
    if (!transition) throw new Error('RUN-07 successful response did not return its committed transition record.');

    const afterGroups = findQueueGroups(await apiGet(page, '/api/extrusion/queue'));
    const afterQueueRows = afterGroups.flatMap((group) => [group.active, ...(Array.isArray(group.waiting) ? group.waiting : [])].filter(Boolean));
    const [sourceLogs, targetLogs, sourceMassBalance, targetMassBalance] = await Promise.all([
      apiGet(page, '/api/extrusion/scrap-logs', { mixture_qr: binding.references.activeQueue.qr }),
      apiGet(page, '/api/extrusion/scrap-logs', { mixture_qr: binding.references.waitingQueue.qr }),
      apiGet(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.references.activeQueue.qr)}`),
      apiGet(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.references.waitingQueue.qr)}`),
    ]);
    const transitionId = Number(transition.id);
    const logs = [...sourceLogs, ...targetLogs].filter((log, index, all) =>
      Number(log.transition_id) === transitionId && all.findIndex((candidate) => Number(candidate.id) === Number(log.id)) === index);
    run07.assertPersistedReadback({
      queues: afterQueueRows,
      transition,
      scrapLogs: logs,
      sourceMassBalance,
      targetMassBalance,
    }, binding);

    const afterTarget = await preflightTarget(page, expectedInstanceId);
    if (JSON.stringify(afterTarget) !== JSON.stringify(target)) throw new Error('RUN-07 health target identity changed after the visible action.');
    const finalChain = loadV2Chain(expectedInstanceId);
    if (finalChain.fileSha256 !== chain.fileSha256 || finalChain.chainVersion !== chain.chainVersion) {
      throw new Error('RUN-07 protected extension chain changed during the scenario.');
    }
    await industrialGlobalSetup();
    postFingerprintVerified = true;

    await testInfo.attach('run07-visible-execution.v2.json', {
      body: Buffer.from(JSON.stringify({
        format: 'traceflow-run07-visible-execution',
        formatVersion: 2,
        runId: 'RUN-07',
        status: 'PERSISTED_READBACK_VERIFIED',
        fixtureClass: 'TEST_ONLY',
        fixtureNamespace: binding.namespace,
        target: { database: target.database, host: target.host, port: target.port, instanceId: expectedInstanceId },
        extension: { chainVersion: chain.chainVersion, fileSha256: chain.fileSha256, fingerprintV3: binding.baseline.fingerprintV3 },
        before: initialVisible,
        action: { route: run07.ACTION_ROUTE, action: actionGate.allowedAction, request: requestBody,
          transitionId, transitionPurgeWeightKg: transition.purge_weight_kg },
        after: { queues: afterQueueRows.filter((queue) => [Number(binding.references.activeQueue.id), Number(binding.references.waitingQueue.id)].includes(Number(queue.id)))
          .map((queue) => ({ id: queue.id, qr: queue.consumption_order_qr_id, formulaId: queue.formula_id, status: queue.status,
            remainingKg: queue.container_remaining_quantity_kg })),
          transitionRecordCount: logs.filter((log) => Number(log.transition_id) === transitionId).length,
          sourceRemainingKg: sourceMassBalance.remaining_mixture_kg,
          estimatedIncomingScrapKg: targetMassBalance.estimated_scrap_kg,
          targetRemainingKg: targetMassBalance.remaining_mixture_kg,
          fingerprintV3VerifiedAfter: postFingerprintVerified },
      }, null, 2), 'utf8'),
      contentType: 'application/json',
    });
  } finally {
    try {
      if (actionDispatchStarted && !postFingerprintVerified) await industrialGlobalSetup();
    } finally {
      releaseLock();
    }
  }
});
