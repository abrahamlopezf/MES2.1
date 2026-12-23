'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const extensionV3 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const extensionV5 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const run07 = require('./run07-production-change.visible.v5.cjs');
const { validateChangeoverRequest } = require('./run07-changeover-request-guard.v1.cjs');
const { classifyChangeoverReadback } = require('./run07-changeover-readback.v1.cjs');

const API_ORIGIN = 'http://127.0.0.1:4001';
const UI_ORIGIN = 'http://127.0.0.1:5174';
const REQUIRED_LOCAL_APP_DATA = 'C:\\Users\\maicr\\AppData\\Local';
const localDataDir = process.env.LOCALAPPDATA || '';
const industrialStore = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
const workspaceRoot = path.resolve(__dirname, '../..');
const actorFile = path.join(industrialStore, 'industrial-accounts.env');
const bindingFile = path.join(industrialStore, 'run07-production-change-binding.v5.json');
const operationLockFile = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
const ENABLED = process.env.TRACEFLOW_RUN07_CHANGEOVER_VISIBLE === '1';
const READBACK_ONLY = process.env.TRACEFLOW_RUN07_READBACK_ONLY === '1';
const REVIEWED = process.env.TRACEFLOW_RUN07_REVIEWED === '1';
const WRITE_LEASE = process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-07';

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

function createProtectedJournal(file, initialEvent) {
  const realRoot = fs.realpathSync(industrialStore);
  if (fs.existsSync(file)) throw new Error('RUN-07 execution evidence already exists; a repeated changeover is refused.');
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(initialEvent)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (error.code === 'EEXIST') throw new Error('RUN-07 execution journal already exists; no changeover was repeated.');
    throw error;
  }
  const realFile = fs.realpathSync(file);
  if (!isInside(realRoot, realFile) || isInside(fs.realpathSync(workspaceRoot), realFile) || !fs.lstatSync(file).isFile()) {
    throw new Error('RUN-07 execution evidence is not in the protected local TraceFlow store.');
  }
  return (event) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(realRoot, fs.realpathSync(file))) {
      throw new Error('RUN-07 protected execution journal path changed.');
    }
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
    const fd = fs.openSync(file, 'a');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function loadV3Chain(expectedInstanceId) {
  const chain = extensionV3.readAndVerifyExtensionChainV3({ localDataDir, expectedInstanceId });
  if (!chain || chain.chainVersion !== 3 || chain.version !== 3) {
    throw new Error('RUN-07 remains blocked before any scenario action: the protected append-only v3 seal is not present and valid.');
  }
  return chain;
}

function loadBinding(expectedInstanceId, chain) {
  let document;
  try { document = JSON.parse(protectedRead(bindingFile, 'Protected RUN-07 v3 TEST_ONLY binding')); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('RUN-07 protected v3 binding is not valid JSON; no scenario operation was attempted.');
    throw error;
  }
  const operatingSeal=extensionV5.readV5({localDataDir,expectedInstanceId});
  return run07.assertBinding(document, expectedInstanceId, chain, operatingSeal);
}

function loadSupervisorAccount() {
  if (process.env.TRACEFLOW_INDUSTRIAL_INCOMING_SUPERVISOR === 'RUN-16') {
    return require('./run06-visible-preparation-helpers.v1.cjs').loadActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
  }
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
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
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
  const scenario = run07.scenarioFor(chain);
  const initialFormulaSpec = scenario?.source;
  const targetFormulaSpec = scenario?.target;
  if (!group || Number(active?.id) !== Number(refs.activeQueue.id) || Number(waiting?.id) !== Number(refs.waitingQueue.id) ||
      Number(active?.formula_id) !== Number(refs.initialFormula.id) || Number(waiting?.formula_id) !== Number(refs.targetFormula.id) ||
      String(active?.consumption_order_qr_id || '') !== refs.activeQueue.qr ||
      String(waiting?.consumption_order_qr_id || '') !== refs.waitingQueue.qr ||
      active?.status !== 'ACTIVA' || waiting?.status !== 'EN_ESPERA' ||
      active?.formula?.code !== initialFormulaSpec?.formulaCode || waiting?.formula?.code !== targetFormulaSpec?.formulaCode ||
      Number(active?.container_remaining_quantity_kg) !== Number(binding.changeover.measurements.activeRemainderKg) ||
      Number(waiting?.container_remaining_quantity_kg) !== Number(binding.changeover.measurements.purgePercentageDenominatorKg)) {
    throw new Error('RUN-07 pre-action queue readback differs from the sealed v3 TEST_ONLY formula, QR, status, or balance binding.');
  }
  return { group, active, waiting };
}

function queueScopedActionSnapshot({ group, waiting }) {
  return {
    allowed_actions: waiting?.allowed_actions ?? group?.allowed_actions,
    actionContract: waiting?.actionContract ?? group?.actionContract,
  };
}

// The operational board omits CANCELADA queues. The container endpoint reads
// the latest persisted queue for the exact QR, including its historical status.
// Scrap-log joins expose the committed transition and its weighing notes.
function persistedChangeoverEvidence({ groups, sourceContainer, logs, sourceMassBalance }, binding) {
  const refs = binding.references;
  const sources = (sourceContainer?.containers || []).filter(c => c.qr_code === refs.activeQueue.qr);
  const targets = (groups || []).filter(g => Number(g.machine?.id) === Number(refs.extruderId))
    .map(g => g.active).filter(q => Number(q?.id) === Number(refs.waitingQueue.id) && q.consumption_order_qr_id === refs.waitingQueue.qr);
  const matching = (logs || []).filter(log => Number(log.transition?.from_queue_id) === Number(refs.activeQueue.id) &&
    Number(log.transition?.to_queue_id) === Number(refs.waitingQueue.id) &&
    log.transition?.from_mixture_qr === refs.activeQueue.qr && log.transition?.to_mixture_qr === refs.waitingQueue.qr);
  const transition = matching[0]?.transition;
  if (sources.length !== 1 || Number(sources[0].queue_id) !== Number(refs.activeQueue.id) ||
      sources[0].queue_status !== 'CANCELADA' || Number(sources[0].extruder_id) !== Number(refs.extruderId) ||
      targets.length !== 1 || targets[0].status !== 'ACTIVA' || matching.length !== 1 ||
      !Number.isSafeInteger(Number(transition?.id)) || Number(transition.id) <= 0 || Number(matching[0].transition_id) !== Number(transition.id)) {
    throw new Error('RUN-07 persisted historical queue or transition identity is unconfirmed.');
  }
  const purge = String(transition.notes || '').match(/(?:^|\|\s*)Purgante pesado: (\d+(?:\.\d+)?) kg\./);
  const remnant = String(transition.notes || '').match(/(?:^|\|\s*)Remanente pesado: (\d+(?:\.\d+)?) kg\b/);
  if (!purge || !remnant) throw new Error('RUN-07 persisted transition weighing notes are missing.');
  // Values are parsed from the committed transition notes, not the POST response.
  return { queues: [{ id: sources[0].queue_id, status: sources[0].queue_status,
    container_remaining_quantity_kg: sourceMassBalance.remaining_mixture_kg }, targets[0]],
    transition: { ...transition, purge_weight_kg: Number(purge[1]), remnant_weight_kg: Number(remnant[1]) },
    transitionLogs: matching };
}

async function readPersistedChangeover(page, binding) {
  const groups = findQueueGroups(await apiGet(page, '/api/extrusion/queue'));
  const [sourceLogs, targetLogs, sourceMassBalance, targetMassBalance, sourceContainer] = await Promise.all([
    apiGet(page, '/api/extrusion/scrap-logs', { mixture_qr: binding.references.activeQueue.qr }),
    apiGet(page, '/api/extrusion/scrap-logs', { mixture_qr: binding.references.waitingQueue.qr }),
    apiGet(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.references.activeQueue.qr)}`),
    apiGet(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.references.waitingQueue.qr)}`),
    apiGet(page, `/api/extrusion/mix/containers/${encodeURIComponent(binding.references.activeQueue.qr)}`),
  ]);
  const logs = [...sourceLogs, ...targetLogs].filter((log, index, all) => all.findIndex(c => Number(c.id) === Number(log.id)) === index);
  const persisted = persistedChangeoverEvidence({ groups, sourceContainer, logs, sourceMassBalance }, binding);
  const verdict = classifyChangeoverReadback({ persisted, sourceLogs, sourceMassBalance, targetMassBalance }, binding);
  return { persisted, sourceMassBalance, targetMassBalance, verdict };
}

test.describe.serial('RUN-07 v3 · cambio visible autorizado', () => {
test('executes one visible changeover and verifies post-commit queue, transition, scrap and fingerprint', async ({ page }, testInfo) => {
  test.skip(!ENABLED && !READBACK_ONLY, 'RUN-07 requires explicit execution or readback opt-in.');
  if (!REVIEWED || (ENABLED && READBACK_ONLY) || (!READBACK_ONLY && !WRITE_LEASE)) throw new Error('RUN-07 requires one reviewed mode and an exclusive writer lease for execution.');
  assertAuthorizedLocalAppData();
  const releaseLock = acquireOperationLock();
  let actionDispatchStarted = false;
  let postFingerprintVerified = false;
  let switchPostCount = 0;
  let requestBody = null;
  let journal = null;
  let journalFile = null;
  let binding = null;
  try {
    const expectedInstanceId = readIndustrialExpectedInstanceId(localDataDir);
    const chain = loadV3Chain(expectedInstanceId);
    binding = loadBinding(expectedInstanceId, chain);
    const account = loadSupervisorAccount();

    // The shared setup opens a read-only target connection and checks the live v3
    // fingerprint against the sealed chain before the UI is allowed to dispatch.
    await industrialGlobalSetup();
    const target = await preflightTarget(page, expectedInstanceId);
    await loginVisible(page, account);

    const currentUser = await apiGet(page, '/api/auth/me');
    const userRole = roleCode(currentUser?.role?.code || currentUser?.role?.name || currentUser?.role);
    const userArea = areaCode(currentUser?.area?.code || currentUser?.role?.area?.code);
    const userPermissions = Array.isArray(currentUser?.permissions) ? currentUser.permissions.map((item) => String(item).toLowerCase()) : [];
    if (userRole !== 'SUPERVISOR_EXTRUSION' || userArea !== 'EXTRUSION' ||
        !userPermissions.includes('extrusion.formulas.manage') || !userPermissions.includes('qr.read') ||
        Number(currentUser?.id) !== Number(binding.references.supervisorUserId)) {
      throw new Error('RUN-07 /auth/me did not prove the bound Extrusion supervisor, area, and effective mix permission.');
    }
    const session = READBACK_ONLY ? null : await apiGet(page, '/api/extrusion/shifts/session/active');
    if (!READBACK_ONLY && (!session || session.status !== 'ABIERTO' || session.is_expired === true || session.handoff_ready_at ||
        Number(session.supervisor_id || session.supervisor?.id) !== Number(currentUser.id) || Number(session.id) !== Number(binding.references.shiftSessionId))) {
      throw new Error('RUN-07 requires the exact already-open supervisor shift session from the protected binding; the test will not open a shift.');
    }

    if (READBACK_ONLY) {
      const original = path.join(industrialStore, `run07-changeover-execution.v5.${binding.executionKey}.journal.jsonl`);
      const history = protectedRead(original, 'Original RUN-07 execution journal').trim().split(/\r?\n/).map(JSON.parse);
      const before = history[0];
      if (before?.event !== 'PRE_ACTION_SNAPSHOT_VERIFIED' || before.namespace !== binding.namespace ||
          before.bindingFileSha256 !== sha256File(bindingFile) || before.extensionFileSha256 !== chain.fileSha256 ||
          before.target?.instanceId !== expectedInstanceId || Number(before.queues?.active?.id) !== Number(binding.references.activeQueue.id) ||
          Number(before.queues?.waiting?.id) !== Number(binding.references.waitingQueue.id) ||
          !history.some(e => e.event === 'UI_WRITE_DISPATCH_ARMED')) {
        throw new Error('RUN-07 recovery requires the original exact pre-action journal and armed dispatch evidence.');
      }
      const readOnlyGate = async route => ['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())
        ? route.continue() : route.abort('blockedbyclient');
      await page.route('**/api/**', readOnlyGate);
      try {
        const result = await readPersistedChangeover(page, binding);
        const afterTarget = await preflightTarget(page, expectedInstanceId);
        const finalChain = loadV3Chain(expectedInstanceId);
        if (JSON.stringify(afterTarget) !== JSON.stringify(target) || finalChain.fileSha256 !== chain.fileSha256) {
          throw new Error('RUN-07 identity or sealed chain changed during readback.');
        }
        run07.assertBinding(binding,expectedInstanceId,finalChain,extensionV5.readV5({localDataDir,expectedInstanceId}));
        await industrialGlobalSetup();
        postFingerprintVerified = true;
        const recoveryFile = path.join(industrialStore, `run07-changeover-readback.v1.${binding.executionKey}.journal.jsonl`);
        const record = createProtectedJournal(recoveryFile, { event: 'READBACK_ONLY_VERIFIED', runId: 'RUN-07',
          status: result.verdict.status, namespace: binding.namespace, instanceId: expectedInstanceId,
          originalJournalSha256: sha256File(original), bindingFileSha256: sha256File(bindingFile),
          extensionFileSha256: chain.fileSha256, guardsAfter: 60, verdict: result.verdict,
          transitionId: Number(result.persisted.transition.id), operationalPosts: 0 });
        record({ event: 'FINAL_PROTECTION_VERIFIED', guardsAfter: 60, fingerprintV3: binding.baseline.fingerprintV3 });
        await testInfo.attach('run07-readback-only.json', { body: Buffer.from(JSON.stringify(result.verdict, null, 2)), contentType: 'application/json' });
        if (result.verdict.status !== 'PASS') throw new Error('RUN-07 PARTIAL: persisted switch verified, source mass projection remains incorrect. No POST retried.');
        return;
      } finally { await page.unroute('**/api/**', readOnlyGate); }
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
    const queueCard = await require('./run07-board-selection.v1.cjs').selectBoundQueueCard(page,before,binding.references,run07.scenarioFor(chain));
    const visibleControl = queueCard.getByRole('button', { name: 'Priorizar / Activar', exact: true });
    await expect(visibleControl).toBeVisible();
    const actionGate = run07.inspectAllowedActionContract(queueScopedActionSnapshot(before));
    if (!actionGate.valid) throw new Error(actionGate.reason);
    const initialVisible = {
      target: { database: target.database, host: target.host, port: target.port, instanceId: expectedInstanceId },
      extension: { chainVersion: chain.chainVersion, fileSha256: chain.fileSha256, namespace: run07.scenarioFor(chain).fixtureNamespace },
      gates: { fingerprintV3MatchesExtensionBefore: true, activeGuards: 60, serializedWriteLockHeld: true },
      references: { extruderId: binding.references.extruderId, shiftSessionId: session.id,
        activeQueueId: before.active.id, waitingQueueId: before.waiting.id,
        activeQr: before.active.consumption_order_qr_id, waitingQr: before.waiting.consumption_order_qr_id },
      actionGate,
      visibleControl: 'Priorizar / Activar',
      switchPostCount: visibleSwitchPosts,
    };

    journalFile = path.join(industrialStore, `run07-changeover-execution.v5.${binding.executionKey}.journal.jsonl`);
    journal = createProtectedJournal(journalFile, {
      timestamp: new Date().toISOString(), event: 'PRE_ACTION_SNAPSHOT_VERIFIED', runId: 'RUN-07', testOnly: true,
      target: { database: target.database, host: target.host, port: target.port, instanceId: expectedInstanceId },
      extensionFileSha256: chain.fileSha256, bindingFileSha256: sha256File(bindingFile), namespace: binding.namespace,
      guardsBefore: 60, fingerprintV3: binding.baseline.fingerprintV3, supervisorUserId: Number(currentUser.id),
      shiftSessionId: Number(session.id),
      queues: { active: { id: Number(before.active.id), qr: before.active.consumption_order_qr_id,
        formulaId: Number(before.active.formula_id), status: before.active.status,
        balanceKg: Number(sourceMassBefore.remaining_mixture_kg) },
        waiting: { id: Number(before.waiting.id), qr: before.waiting.consumption_order_qr_id,
          formulaId: Number(before.waiting.formula_id), status: before.waiting.status,
          balanceKg: Number(targetMassBefore.remaining_mixture_kg) } },
      priorMatchingTransitions: priorTransitions.length, actionContract: actionGate,
    });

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
    journal({ event: 'UI_WRITE_DISPATCH_ARMED', action: actionGate.allowedAction, route: run07.ACTION_ROUTE,
      queueId: Number(binding.references.waitingQueue.id), requestContract: {
        purgeWeightKg: Number(measurements.purgeWeightKg), purgePercentage: Number(measurements.purgePercentage),
        remnantWeightKg: Number(measurements.remnantWeightKg), disposition: measurements.remainingMixDisposition,
      } });
    let authorizedDispatches = 0;
    let rejectedWrite = false;
    let rejectDispatch;
    const rejectedDispatch = new Promise((resolve) => { rejectDispatch = resolve; });
    const guardWrite = async (route) => {
      const request = route.request();
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return route.continue();
      try {
        validateChangeoverRequest(request, binding, session.shift_code);
        if (++authorizedDispatches !== 1) throw new Error('Duplicate switch dispatch.');
      } catch {
        rejectedWrite = true;
        rejectDispatch();
        return route.abort('blockedbyclient');
      }
      return route.continue();
    };
    await page.route('**/api/**', guardWrite);
    let postRequest, postResponse;
    try {
      actionDispatchStarted = true;
      await page.getByRole('button', { name: 'Confirmar e Iniciar Nueva Mezcla' }).click();
      const result = await Promise.race([
        Promise.all([postRequestPromise, postResponsePromise]),
        rejectedDispatch.then(() => { throw new Error('RUN-07 write rejected before dispatch; inspect state before retry.'); }),
      ]);
      [postRequest, postResponse] = result;
      if (rejectedWrite || authorizedDispatches !== 1) throw new Error('RUN-07 switch dispatch count is unconfirmed.');
    } finally { await page.unroute('**/api/**', guardWrite); }
    switchPostCount = visibleSwitchPosts;
    requestBody = postRequest.postDataJSON();
    run07.assertActionRequest(requestBody, binding);
    if (switchPostCount !== 1 || postResponse.status() !== 200) {
      throw new Error(`RUN-07 expected exactly one successful UI POST; observed ${switchPostCount} request(s) and HTTP ${postResponse.status()}.`);
    }
    const responseBody = await postResponse.json().catch(() => null);
    if (responseBody?.success !== true) throw new Error('RUN-07 switch response is unconfirmed; inspect persisted state before any retry.');
    journal({ event: 'ACTION_RESPONSE_RECEIVED', route: run07.ACTION_ROUTE, status: postResponse.status(), postCount: switchPostCount });

    const { persisted, sourceMassBalance, targetMassBalance, verdict } = await readPersistedChangeover(page, binding);
    const afterQueueRows = persisted.queues;
    const transition = persisted.transition;
    const transitionId = Number(transition.id);
    const logs = persisted.transitionLogs;
    journal({ event: verdict.status === 'PASS' ? 'PERSISTED_READBACK_VERIFIED' : 'PERSISTED_READBACK_PARTIAL', verdict,
      sourceQueue: { id: Number(binding.references.activeQueue.id),
        status: afterQueueRows.find((queue) => Number(queue.id) === Number(binding.references.activeQueue.id))?.status,
        remainingKg: Number(sourceMassBalance.remaining_mixture_kg) },
      targetQueue: { id: Number(binding.references.waitingQueue.id),
        status: afterQueueRows.find((queue) => Number(queue.id) === Number(binding.references.waitingQueue.id))?.status,
        remainingKg: Number(targetMassBalance.remaining_mixture_kg) },
      transitionId, matchingScrapRecords: logs.filter((log) => Number(log.transition_id) === transitionId).length,
      estimatedScrapKg: Number(targetMassBalance.estimated_scrap_kg), postCount: switchPostCount });

    const afterTarget = await preflightTarget(page, expectedInstanceId);
    if (JSON.stringify(afterTarget) !== JSON.stringify(target)) throw new Error('RUN-07 health target identity changed after the visible action.');
    const finalChain = loadV3Chain(expectedInstanceId);
    if (finalChain.fileSha256 !== chain.fileSha256 || finalChain.chainVersion !== chain.chainVersion) {
      throw new Error('RUN-07 protected extension chain changed during the scenario.');
    }
    run07.assertBinding(binding,expectedInstanceId,finalChain,extensionV5.readV5({localDataDir,expectedInstanceId}));
    await industrialGlobalSetup();
    postFingerprintVerified = true;
    journal({ event: 'FINAL_PROTECTION_VERIFIED', targetIdentityUnchanged: true, guardsAfter: 60,
      fingerprintV3: binding.baseline.fingerprintV3, extensionFileSha256Unchanged: true,
      timestamp: new Date().toISOString() });

    await testInfo.attach('run07-visible-execution.v5.json', {
      body: Buffer.from(JSON.stringify({
        format: 'traceflow-run07-visible-execution',
        formatVersion: 5,
        runId: 'RUN-07',
        status: verdict.status === 'PASS' ? 'PERSISTED_READBACK_VERIFIED' : 'PARTIAL',
        readbackVerdict: verdict,
        fixtureClass: 'TEST_ONLY',
        fixtureNamespace: binding.namespace,
        target: { database: target.database, host: target.host, port: target.port, instanceId: expectedInstanceId },
        extension: { chainVersion: chain.chainVersion, fileSha256: chain.fileSha256, measurementContractSha256: binding.measurementContractSha256, fingerprintV3: binding.baseline.fingerprintV3,
          operationalSealSha256: binding.baseline.operationalSealFileSha256 },
        before: initialVisible,
        protectedJournalFile: path.basename(journalFile),
        action: { route: run07.ACTION_ROUTE, action: actionGate.allowedAction, request: requestBody,
          transitionId, transitionPurgeWeightKgFromPersistedNotes: transition.purge_weight_kg,
          transitionRemnantWeightKgFromPersistedNotes: transition.remnant_weight_kg },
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
    if (verdict.status !== 'PASS') throw new Error('RUN-07 PARTIAL: persisted switch verified, source mass projection remains incorrect. No POST retried.');
  } finally {
    try {
      if (actionDispatchStarted && !postFingerprintVerified) {
        try {
          await industrialGlobalSetup();
          journal?.({ event: 'FINAL_PROTECTION_RECOVERED_AFTER_TEST_FAILURE', guardsAfter: 60,
            fingerprintV3: binding?.baseline?.fingerprintV3 || null,
            timestamp: new Date().toISOString() });
        } catch {
          journal?.({ event: 'FINAL_PROTECTION_CHECK_FAILED_AFTER_ACTION', timestamp: new Date().toISOString() });
        }
      }
    } finally {
      releaseLock();
    }
  }
});
});
