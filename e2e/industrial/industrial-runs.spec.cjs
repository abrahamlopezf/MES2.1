'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { test, expect } = require('@playwright/test');
const { loadSyntheticAccounts, loadProfileAccounts, parseCredentialAssignments, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const { validateRunCatalog, buildRunCatalogEvidence, createRunFixtureIdentity } = require('./run-catalog.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const { getRun16FixtureContract, validateRun16FixtureBinding, validateRun16AcceptanceWindow } = require('./run16-preflight.cjs');
const { validateRun18ConcurrencyEvidence } = require('./run18-concurrency.cjs');
const {
  selectRunTestOnlyMaterial,
  matchRunTestOnlyMaterialApiRecord,
} = require('./run-material-provenance.cjs');
const {
  parseWarehouseObserverCredential,
  validateWarehouseObserverIdentity,
} = require('./warehouse-observer.cjs');
const industrialSetupContract = require('./industrial-global-setup.cjs');
const operatingBaselineContract = require('../../backend/src/scripts/qa-industrial-admin/seal-operating-baseline');
const fingerprintTransition = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const { openTargetConnection } = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');

const localDataDir = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const credentialsDir = path.join(localDataDir, 'TraceFlow', 'qa-access-credentials');
let cachedIndustrialAccounts = null;
const frontendUrl = process.env.TRACEFLOW_QA_FRONTEND_URL || 'http://127.0.0.1:5174';
const apiOrigin = process.env.TRACEFLOW_QA_API_ORIGIN || 'http://127.0.0.1:4001';
const evidenceDir = process.env.TRACEFLOW_QA_EVIDENCE_DIR || path.join(os.tmpdir(), 'traceflow-industrial-evidence');
const handoffUsername = 'qa_run16_supervisor_extrusion_incoming';
const run16OutgoingUsername = 'qa_release_supervisor_extrusion';
const run16IncomingCredentialName = 'run16-handoff-supervisor.env';
const run16FixtureSeederPath = path.resolve(__dirname, '../../backend/src/scripts/qa-industrial-admin/prepare-run16-operational-fixture.js');
const loginPath = '/api/auth/login';
const activeSessionPath = '/api/extrusion/shifts/session/active';
const run16ExpectedContainerKg = 250;
const RUN16_FIXTURE_PREPARATION_BLOCKER = 'RUN-16 requires the separately guarded TEST_ONLY fixture executor and a UI-opened shift session; no production or Master Data fixture is accepted.';

function loadIndustrialAccounts() {
  if (!cachedIndustrialAccounts) {
    cachedIndustrialAccounts = loadSyntheticAccounts({
      profileFile: process.env.TRACEFLOW_QA_CREDENTIALS_FILE || path.join(credentialsDir, 'qa-manual-access.txt'),
      handoffFile: process.env.TRACEFLOW_QA_HANDOFF_CREDENTIALS_FILE || path.join(credentialsDir, 'qa-supervisor-extrusion-handoff.txt'),
    });
  }
  return cachedIndustrialAccounts;
}

function protectedWarehouseAdminCredentialPath() {
  const protectedDirectory = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  const configured = process.env.TRACEFLOW_QA_ADMIN_CREDENTIALS_FILE
    || path.join(protectedDirectory, 'industrial-warehouse-admin.env');
  const resolved = path.resolve(configured);
  const relative = path.relative(protectedDirectory, resolved);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('Protected TEST_ONLY Almacén administrator credentials must be inside the local TraceFlow QA industrial store.');
  }
  return resolved;
}

function isPathInsideDirectory(directory, target) {
  const relative = path.relative(directory, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function loadRun16SupervisorAccounts() {
  const protectedDirectory = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  try {
    const realLocalData = fs.realpathSync(localDataDir);
    const realStore = fs.realpathSync(protectedDirectory);
    const workspaceRoot = fs.realpathSync(path.resolve(__dirname, '../..'));
    const outgoingPath = fs.realpathSync(path.join(realStore, 'industrial-accounts.env'));
    const incomingPath = fs.realpathSync(path.join(realStore, run16IncomingCredentialName));
    for (const candidate of [outgoingPath, incomingPath]) {
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile() || stat.isSymbolicLink() || !isPathInsideDirectory(realLocalData, realStore)
        || !isPathInsideDirectory(realStore, candidate) || isPathInsideDirectory(workspaceRoot, candidate)) {
        throw new Error('RUN-16 credential source is outside the protected local QA store.');
      }
    }
    const outgoingRows = loadProfileAccounts(outgoingPath).filter((account) => account.username === run16OutgoingUsername
      && account.role === 'SUPERVISOR_EXTRUSION' && account.area === 'EXTRUSION');
    if (outgoingRows.length !== 1) throw new Error('Protected outgoing supervisor credentials are missing or ambiguous.');

    const incomingBytes = fs.readFileSync(incomingPath);
    const incomingSource = incomingBytes.toString('utf8').replace(/^\uFEFF/, '');
    const fields = parseCredentialAssignments(incomingSource);
    const instanceLine = /^DB_TEST_INSTANCE_ID\s*=\s*([a-f0-9-]{36})\s*$/im.exec(incomingSource);
    const purposeLine = /^ACCOUNT_PURPOSE\s*=\s*TEST_ONLY_RUN16_INCOMING_SUPERVISOR\s*$/im.test(incomingSource);
    const incoming = {
      username: fields.get('QA_USERNAME'),
      password: fields.get('QA_PASSWORD'),
      role: roleCode(fields.get('QA_ROLE')),
      area: areaCode(fields.get('QA_AREA')),
    };
    if (incoming.username !== handoffUsername || incoming.password?.length < 32
      || incoming.role !== 'SUPERVISOR_EXTRUSION' || incoming.area !== 'EXTRUSION'
      || instanceLine?.[1] !== readIndustrialExpectedInstanceId() || !purposeLine) {
      throw new Error('Protected RUN-16 incoming credential does not match the TEST_ONLY actor and industrial instance contract.');
    }
    return { outgoing: outgoingRows[0], incoming };
  } catch {
    throw new Error('Protected TEST_ONLY RUN-16 supervisor credentials or local ACL binding are unavailable.');
  }
}

function prepareRun16FixtureWithMigrator({ executionKey, sessionId }) {
  const spawnResult = spawnSync(process.execPath, [run16FixtureSeederPath, String(sessionId)], {
    cwd: path.resolve(__dirname, '../..'),
    env: { ...process.env, LOCALAPPDATA: localDataDir, TRACEFLOW_RUN16_EXECUTION_KEY: executionKey },
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (spawnResult.error) throw new Error('Protected RUN-16 fixture executor could not start.');
  if (spawnResult.status !== 0) {
    const detail = String(spawnResult.stderr || '').replace(/\r?\n/g, ' ').slice(0, 700);
    throw new Error('Protected RUN-16 fixture executor failed closed' + (detail ? ': ' + detail : '.'));
  }
  const outputLine = String(spawnResult.stdout || '').trim().split(/\r?\n/).at(-1);
  let evidence;
  try { evidence = JSON.parse(outputLine); }
  catch { throw new Error('Protected RUN-16 fixture executor returned no machine-readable commit evidence.'); }
  if (evidence.committed !== true || evidence.target !== 'sistema_enterprise_qa_industrial_disposable'
    || evidence.instanceId !== readIndustrialExpectedInstanceId() || Number(evidence.sessionId) !== Number(sessionId)
    || evidence.executionKey !== executionKey || evidence.guardCountBefore !== 60 || evidence.guardCountAfter !== 60
    || evidence.fingerprintV3Before !== evidence.fingerprintV3After
    || evidence.fixture?.preparationKg !== 500 || evidence.fixture?.queueBalanceKg !== 500
    || evidence.fixture?.generationEvents !== 2) {
    throw new Error('Protected RUN-16 fixture commit evidence did not satisfy target, guard, baseline and mass-balance bindings.');
  }
  return evidence;
}

function loadTestOnlyWarehouseAdmin() {
  let source;
  try {
    const configuredPath = protectedWarehouseAdminCredentialPath();
    const realLocalData = fs.realpathSync(localDataDir);
    const realStore = fs.realpathSync(path.join(localDataDir, 'TraceFlow'));
    const realCredentialFile = fs.realpathSync(configuredPath);
    const workspaceRoot = fs.realpathSync(path.resolve(__dirname, '../..'));
    if (!isPathInsideDirectory(realLocalData, realStore)
      || !isPathInsideDirectory(realStore, realCredentialFile)
      || isPathInsideDirectory(workspaceRoot, realCredentialFile)) {
      throw new Error('protected credential path outside the local TraceFlow QA store');
    }
    source = fs.readFileSync(realCredentialFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    throw new Error('The protected TEST_ONLY ADMIN_ALM credential file is unavailable.');
  }
  const expected = new Set(['QA_USERNAME', 'QA_PASSWORD', 'QA_ROLE', 'QA_AREA']);
  const values = new Map();
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^(?:export\s+)?(QA_USERNAME|QA_PASSWORD|QA_ROLE|QA_AREA)\s*=\s*(.*?)\s*$/.exec(trimmed);
    if (!match) continue;
    const [, key] = match;
    if (values.has(key)) throw new Error('The protected TEST_ONLY ADMIN_ALM credential file contains a duplicate authorized field.');
    let value = match[2];
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (!value.trim()) throw new Error('The protected TEST_ONLY ADMIN_ALM credential file has a blank authorized field.');
    values.set(key, value);
  }
  const missing = [...expected].filter((key) => !values.get(key));
  if (missing.length) throw new Error('The protected TEST_ONLY ADMIN_ALM credential file is missing a required authorized field.');
  if (values.get('QA_USERNAME') !== 'qa_test_only_admin_warehouse'
    || values.get('QA_ROLE') !== 'ADMIN_ALM' || values.get('QA_AREA').toUpperCase() !== 'ALMACEN') {
    throw new Error('The protected credential record does not identify the authorized TEST_ONLY ADMIN_ALM in ALMACEN.');
  }
  return {
    username: values.get('QA_USERNAME'),
    password: values.get('QA_PASSWORD'),
    role: values.get('QA_ROLE'),
    area: values.get('QA_AREA').toUpperCase(),
  };
}

function protectedWarehouseObserverCredentialPath() {
  const protectedDirectory = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  const configured = process.env.TRACEFLOW_QA_WAREHOUSE_ACCOUNTS_FILE
    || path.join(protectedDirectory, 'industrial-accounts.env');
  const resolved = path.resolve(configured);
  const relative = path.relative(protectedDirectory, resolved);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('Protected SUP_ALM credentials must be inside the local TraceFlow QA industrial store.');
  }
  return resolved;
}

function loadTestOnlyWarehouseObserver() {
  try {
    const configuredPath = protectedWarehouseObserverCredentialPath();
    const realLocalData = fs.realpathSync(localDataDir);
    const realStore = fs.realpathSync(path.join(localDataDir, 'TraceFlow'));
    const realCredentialFile = fs.realpathSync(configuredPath);
    const workspaceRoot = fs.realpathSync(path.resolve(__dirname, '../..'));
    if (!isPathInsideDirectory(realLocalData, realStore)
      || !isPathInsideDirectory(realStore, realCredentialFile)
      || isPathInsideDirectory(workspaceRoot, realCredentialFile)) {
      throw new Error('protected observer credential path outside local TraceFlow QA store');
    }
    return parseWarehouseObserverCredential(fs.readFileSync(realCredentialFile, 'utf8'));
  } catch {
    throw new Error('The protected TEST_ONLY SUP_ALM observer credential file is unavailable or invalid.');
  }
}

function loadValidatedTestOnlyMaterialProvenance() {
  const initialization = industrialSetupContract.readProtectedJson(operatingBaselineContract.getInitReportPath());
  const operating = industrialSetupContract.readProtectedJson(operatingBaselineContract.getOperatingBaselinePath());
  const candidate = industrialSetupContract.readProtectedJson(fingerprintTransition.candidateArtifactPath());
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  industrialSetupContract.assertOperationalEvidenceBindings({
    report: initialization.document,
    reportFileSha256: initialization.fileSha256,
    candidateReport: candidate.document,
    candidateArtifactFileSha256: candidate.fileSha256,
    operationalBaseline: operating.document,
    expectedInstanceId,
  });
  operatingBaselineContract.assertOperatingBaselineContract(operating.document);
  if (initialization.document.formatVersion !== 1 || initialization.document.committed !== true
    || initialization.document.guardTriggersPreserved !== 60
    || !operatingBaselineContract.verifyInitializationReportSeal(initialization.document)
    || !isDeepStrictEqual(operating.document.transitionEvidence.initializationTarget, initialization.document.target)) {
    throw new Error('Private initialization report does not meet the committed, sealed 60-guard contract.');
  }
  return initialization.document.insertChangeSet?.testOnlyMaterialProvenance;
}

function runMaterialEvidence(record) {
  return {
    source_internal_code: record.sourceInternalCode,
    test_only_internal_code: record.testOnlyInternalCode,
    test_only_material_code: record.testOnlyMaterialCode,
    material_id: record.materialId,
    base_unit_code: record.baseUnitCode,
  };
}

function resolveRunTestOnlyMaterial(runId, apiRows) {
  let provenance;
  try {
    provenance = loadValidatedTestOnlyMaterialProvenance();
  } catch {
    return { blocker: 'The private initialization report/baseline seal or target binding could not verify TEST_ONLY material provenance.' };
  }
  const selection = selectRunTestOnlyMaterial(provenance, runId);
  if (!selection.valid) return { blocker: 'The sealed initialization report has invalid or insufficient TEST_ONLY material provenance for ' + runId + '.' };
  const apiMatch = matchRunTestOnlyMaterialApiRecord(selection.material, apiRows);
  if (!apiMatch.valid) return { blocker: 'The material API did not prove the report-bound ' + runId + ' TEST_ONLY material as active with exact KG base-unit code.' };
  return { material: apiMatch.material, material_provenance: runMaterialEvidence(selection.material) };
}

function assertLoopback(value, ports, label) {
  let endpoint;
  try { endpoint = new URL(value); } catch { throw new Error(label + ' must be a local QA URL.'); }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || !ports.includes(endpoint.port)) {
    throw new Error(label + ' must use an approved loopback QA port.');
  }
}
assertLoopback(frontendUrl, ['5174', '5181'], 'TRACEFLOW_QA_FRONTEND_URL');
assertLoopback(apiOrigin, ['4001', '4003'], 'TRACEFLOW_QA_API_ORIGIN');

function saveEvidence(runId, result) {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const protectedStore = fs.realpathSync(path.join(localDataDir, 'TraceFlow', 'qa-industrial'));
  const evidenceStore = fs.realpathSync(evidenceDir);
  if (evidenceStore === protectedStore || isPathInsideDirectory(protectedStore, evidenceStore)) {
    throw new Error('Industrial run evidence must be written outside the protected QA artifact store.');
  }
  fs.writeFileSync(path.join(evidenceStore, runId.toLowerCase() + '.json'), JSON.stringify({
    run_id: runId,
    generated_at: new Date().toISOString(),
    ...result,
  }, null, 2) + '\n', { mode: 0o600 });
}

async function assertDisposableTarget(request) {
  const response = await request.get(apiOrigin + '/api/health/test-target');
  const body = await response.json().catch(() => null);
  return assertIndustrialTargetResponse(response.status(), body, readIndustrialExpectedInstanceId());
}

async function authenticateTestOnlyWarehouseAdmin(page, testInfo, runId, fixture) {
  let account;
  try {
    account = loadTestOnlyWarehouseAdmin();
  } catch {
    await requireExpectedState(testInfo, runId, 'Protected TEST_ONLY ADMIN_ALM credentials are absent or invalid; no QR or warehouse mutation was attempted.', {
      status: 'BLOCKED', fixture_id: fixture?.fixture_id || null, qr_batch_created: false,
    });
  }
  const user = await loginThroughForm(page, account, ['ADMIN_ALM']);
  if (user.areaCode !== 'ALMACEN' || !user.areaId) {
    await requireExpectedState(testInfo, runId, 'The authenticated TEST_ONLY ADMIN_ALM did not resolve to the canonical ALMACEN area.', {
      status: 'BLOCKED', fixture_id: fixture?.fixture_id || null, qr_batch_created: false,
    });
  }
  const response = await authenticatedGet(page, '/api/auth/me');
  const current = response.status === 200 ? responseData(response.body) : null;
  const role = String(current?.role?.code || '').toUpperCase();
  const area = String(current?.area?.code || '').toUpperCase();
  const permissions = Array.isArray(current?.permissions) ? current.permissions.map((value) => String(value).toLowerCase()) : [];
  const canGenerate = permissions.some((permission) => ['qr.generate', 'qr.create'].includes(permission));
  if (response.status !== 200 || role !== 'ADMIN_ALM' || area !== 'ALMACEN'
    || Number(current?.area?.id) !== Number(user.areaId) || !canGenerate) {
    await requireExpectedState(testInfo, runId, 'Live /api/auth/me does not prove the required ADMIN_ALM area and effective QR generation permission; no QR batch POST was attempted.', {
      status: 'BLOCKED', fixture_id: fixture?.fixture_id || null, qr_batch_created: false,
      authorization: { role, area, qr_generate_or_create: canGenerate },
    });
  }
  return {
    account,
    user,
    authorization: {
      role, area, areaId: Number(current.area.id), userId: Number(user.id),
      qr_generate_or_create: canGenerate,
    },
  };
}

async function attachVerifiedTestOnlyWarehouseAdminSession(page, testInfo, runId, fixture, actor, session) {
  if (!session?.token || !session?.userJson) {
    await requireExpectedState(testInfo, runId, 'The primary TEST_ONLY ADMIN_ALM session could not be shared with the concurrent request context; no receipt mutation was attempted.', {
      status: 'BLOCKED', fixture_id: fixture?.fixture_id || null, qr_batch_created: false,
    });
  }
  await page.addInitScript((state) => {
    localStorage.setItem('auth_token', state.token);
    localStorage.setItem('auth_user', state.userJson);
  }, session);
  await page.goto(new URL('/login', frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
  const response = await authenticatedGet(page, '/api/auth/me');
  const current = response.status === 200 ? responseData(response.body) : null;
  const role = String(current?.role?.code || '').toUpperCase();
  const area = String(current?.area?.code || '').toUpperCase();
  const permissions = Array.isArray(current?.permissions) ? current.permissions.map((value) => String(value).toLowerCase()) : [];
  const canGenerate = permissions.some((permission) => ['qr.generate', 'qr.create'].includes(permission));
  if (response.status !== 200 || Number(current?.id) !== Number(actor.user.id)
    || role !== 'ADMIN_ALM' || area !== 'ALMACEN'
    || Number(current?.area?.id) !== Number(actor.user.areaId) || !canGenerate) {
    await requireExpectedState(testInfo, runId, 'The shared TEST_ONLY ADMIN_ALM session did not verify the same area and effective QR generation permission in the concurrent context.', {
      status: 'BLOCKED', fixture_id: fixture?.fixture_id || null, qr_batch_created: false,
      authorization: { role, area, qr_generate_or_create: canGenerate },
    });
  }
  return {
    account: actor.account,
    user: { id: Number(current.id), areaId: Number(current.area.id), role, areaCode: area },
    authorization: { role, area, areaId: Number(current.area.id), userId: Number(current.id), qr_generate_or_create: canGenerate },
  };
}

async function authenticateTestOnlyWarehouseObserver(page, testInfo, runId, fixture, expectedAreaId) {
  let account;
  try {
    account = loadTestOnlyWarehouseObserver();
  } catch {
    await requireExpectedState(testInfo, runId, 'Protected TEST_ONLY SUP_ALM credentials are absent or invalid; no stock or lot GET was attempted.', {
      status: 'BLOCKED', fixture_id: fixture?.fixture_id || null, observer_authorized: false,
    });
  }
  const user = await loginThroughForm(page, account, ['SUP_ALM']);
  const response = await authenticatedGet(page, '/api/auth/me');
  const validation = validateWarehouseObserverIdentity(response.status, response.body, expectedAreaId || user.areaId);
  if (!validation.valid || user.role !== 'SUP_ALM' || user.areaCode !== 'ALMACEN'
    || Number(user.areaId) !== Number(expectedAreaId || user.areaId)) {
    await requireExpectedState(testInfo, runId, 'Live /api/auth/me did not prove the existing SUP_ALM Almacén identity and effective permissions for inventory, lots, and lot details; no stock or lot GET was attempted.', {
      status: 'BLOCKED', fixture_id: fixture?.fixture_id || null,
      observer_authorized: false,
      observer_authorization: validation.authorization,
      observer_blocker: validation.reason || 'LOGIN_AREA_MISMATCH',
    });
  }
  return { user, authorization: validation.authorization };
}

function qrPreparationEvidencePath(runId) {
  return path.join(evidenceDir, runId.toLowerCase() + '.json');
}

function readPriorQrPreparationEvidence(runId) {
  const filePath = qrPreparationEvidencePath(runId + '-QR-PREP');
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false };
    return { exists: true, blocker: 'The prior QR preparation evidence could not be read safely; no QR mutation was attempted.' };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { exists: true, blocker: 'Prior QR preparation evidence is not a regular file; refusing to overwrite or resume it.' };
  }
  try {
    const bytes = fs.readFileSync(filePath);
    const document = JSON.parse(bytes.toString('utf8'));
    return {
      exists: true,
      bytes,
      document,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    return { exists: true, blocker: 'Prior QR preparation evidence is malformed; refusing to overwrite or resume it.' };
  }
}

function validateLocalRun19ResumeState(fixture, protectedResume) {
  const localRun = readPriorQrPreparationEvidence('RUN-19');
  if (localRun.blocker) return { valid: false, blocker: localRun.blocker };
  if (localRun.exists && localRun.document?.fixture_id === fixture.fixture_id) {
    const attemptedReceipt = localRun.document.receipt_post_attempted === true
      || localRun.document.first_http_status != null
      || localRun.document.backend_status != null
      || localRun.document.retry_http_status != null
      || Number(localRun.document.attempts) > 0
      || localRun.document.after_lost_response !== undefined;
    if (attemptedReceipt || String(localRun.document.status || '').toUpperCase() === 'PASS') {
      return { valid: false, blocker: 'Local RUN-19 evidence shows a receipt attempt or completed run; the protected pre-rerun batch cannot be replayed.' };
    }
  }

  const localQr = readPriorQrPreparationEvidence('RUN-19-QR-PREP');
  if (localQr.blocker) return { valid: false, blocker: localQr.blocker };
  if (localQr.exists && localQr.document?.fixture_id === fixture.fixture_id) {
    const document = localQr.document;
    const sameBatch = Number(document.qr_batch_id || document.batch_id || document.resume_contract?.batch?.id) === protectedResume.batchId
      && String(document.qr_batch_code || document.batch_code || document.resume_contract?.batch?.batch_code || '') === protectedResume.batchCode;
    const resumableLocalPartial = String(document.status || '').toUpperCase() === 'PARTIAL'
      && (document.blocker === 'The Almacén availability API did not verify a fresh active virgin GENERAL/RECEPTION QR for this batch.'
        || document.resume_contract?.resumable === true)
      && document.receipt_post_attempted !== true;
    const inProgressResume = String(document.status || '').toUpperCase() === 'RESUMING'
      && document.resume_contract?.resumable === true && document.receipt_post_attempted === false;
    if (!sameBatch || (!resumableLocalPartial && !inProgressResume)) {
      return { valid: false, blocker: 'Local QR preparation evidence is not the exact permitted partial state for this batch; refusing replay.' };
    }
  }
  return { valid: true };
}

async function readAllAvailableWarehouseQrCodes(page) {
  const pageSize = 500;
  let offset = 0;
  let total = null;
  const items = [];
  const seenIds = new Set();
  try {
    do {
      const response = await authenticatedGet(page, `/api/qr/identity-requests/available-codes?limit=${pageSize}&offset=${offset}`);
      if (response.status !== 200) return { blocker: 'Authenticated active-QR read failed; no QR batch was created or resumed.' };
      const data = responseData(response.body);
      const pageItems = responseItems(response.body);
      const reportedTotal = Number(data?.total);
      if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0 || pageItems.length > pageSize
        || (total !== null && total !== reportedTotal)) {
        return { blocker: 'The active-QR endpoint pagination contract was inconsistent; no QR batch was created or resumed.' };
      }
      total = reportedTotal;
      for (const item of pageItems) {
        const id = Number(item?.id);
        if (!Number.isSafeInteger(id) || id <= 0 || seenIds.has(id)) {
          return { blocker: 'The active-QR endpoint returned an invalid or repeated identity; no QR batch was created or resumed.' };
        }
        seenIds.add(id);
        items.push(item);
      }
      if (offset + pageItems.length >= total) break;
      if (pageItems.length === 0) return { blocker: 'Active-QR pagination stopped before all records were read; no QR batch was created or resumed.' };
      offset += pageItems.length;
    } while (offset < total);
  } catch {
    return { blocker: 'Authenticated active-QR read was unavailable; no QR batch was created or resumed.' };
  }
  if (items.length !== total) return { blocker: 'The active-QR endpoint count did not match the complete read; no QR batch was created or resumed.' };
  return { items, total };
}

function verifyAvailableQrTokens(tokens, { batchId, quantity, areaId, nomenclaturePrefix, expectedQrs = null }) {
  if (tokens.length !== quantity || new Set(tokens.map((token) => Number(token.id))).size !== quantity
    || new Set(tokens.map((token) => String(token.qr_code || ''))).size !== quantity) {
    return { valid: false, blocker: 'The exact QR batch did not expose the expected number of distinct active identities.' };
  }
  const normalized = tokens.map((token) => {
    const assignedAreaId = Number(token.assigned_area_id || token.batch_assigned_area_id || 0);
    const qrCode = String(token.qr_code || '');
    const purpose = String(token.purpose || '').toUpperCase();
    return { id: Number(token.id), qr_code: qrCode, purpose, assigned_area_id: assignedAreaId };
  }).sort((left, right) => left.id - right.id);
  if (tokens.some((token) => Number(token.batch_id) !== Number(batchId)
    || String(token.status).toUpperCase() !== 'UNASSIGNED'
    || !['GENERAL', 'RECEPTION'].includes(String(token.purpose || '').toUpperCase())
    || !String(token.qr_code || '').startsWith(nomenclaturePrefix + '-')
    || Number(token.assigned_area_id || token.batch_assigned_area_id || 0) !== Number(areaId))) {
    return { valid: false, blocker: 'The active-QR readback did not match the exact batch, run prefix, area, status, or label purpose.' };
  }
  if (expectedQrs && !isDeepStrictEqual(normalized, [...expectedQrs].sort((left, right) => Number(left.id) - Number(right.id)))) {
    return { valid: false, blocker: 'The active QR identities differ from the exact identities in prior partial evidence.' };
  }
  return { valid: true, qrs: normalized };
}

function readProtectedRun19ResumeEvidence() {
  const archiveDirectory = path.join(localDataDir, 'TraceFlow', 'qa-industrial', 'runs-20261214');
  const files = {
    run: path.join(archiveDirectory, 'run-19-pre-rerun-20261214-0745.json'),
    qr: path.join(archiveDirectory, 'run-19-qr-prep-pre-rerun-20261214-0745.json'),
  };
  try {
    const realStore = fs.realpathSync(path.join(localDataDir, 'TraceFlow', 'qa-industrial'));
    const realArchive = fs.realpathSync(archiveDirectory);
    if (!isPathInsideDirectory(realStore, realArchive)) throw new Error('archive outside protected store');
    const documents = {};
    const hashes = {};
    for (const [key, filePath] of Object.entries(files)) {
      const stat = fs.lstatSync(filePath);
      const realFile = fs.realpathSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || !isPathInsideDirectory(realArchive, realFile)) {
        throw new Error('invalid archived evidence file');
      }
      const bytes = fs.readFileSync(realFile);
      documents[key] = JSON.parse(bytes.toString('utf8'));
      hashes[key] = createHash('sha256').update(bytes).digest('hex');
    }
    return { valid: true, documents, hashes };
  } catch {
    return { valid: false, blocker: 'The two protected RUN-19 pre-rerun artifacts are unavailable or unsafe; no new QR batch will be generated.' };
  }
}

function validateProtectedRun19ResumeEvidence(archives, { fixture, targetIdentity, authorization, quantity, materialProvenance }) {
  if (!archives?.valid) return { valid: false, blocker: archives?.blocker || 'Protected RUN-19 resume evidence is unavailable.' };
  const run = archives.documents.run;
  const qr = archives.documents.qr;
  const fixtureId = fixture.fixture_id;
  const batchId = Number(qr?.resume_contract?.batch?.id || qr?.qr_batch_id || qr?.batch_id);
  const batchCode = String(qr?.resume_contract?.batch?.batch_code || qr?.qr_batch_code || qr?.batch_code || '');
  const qrCodes = Array.isArray(qr?.resume_contract?.expected_qrs)
    ? qr.resume_contract.expected_qrs
    : (Array.isArray(qr?.qr_codes) ? qr.qr_codes : []);
  const runBatchIdValue = run?.qr_batch_id ?? run?.resume_contract?.batch?.id ?? run?.batch_id;
  const runBatchId = runBatchIdValue == null ? null : Number(runBatchIdValue);
  const runBatchCode = String(run?.qr_batch_code || run?.resume_contract?.batch?.batch_code || run?.batch_code || '');
  const allowedPreReceiptState = String(run?.status || '').toUpperCase() === 'PARTIAL'
    && (run?.qr_fixture_preparation === 'PARTIAL' || String(run?.blocker || '').includes('QR preparation'))
    && run?.receipt_post_attempted !== true && run?.first_http_status == null
    && !(Number(run?.attempts) > 0);

  if (run?.run_id !== 'RUN-19' || qr?.run_id !== 'RUN-19-QR-PREP'
    || String(qr?.status || '').toUpperCase() !== 'PARTIAL'
    || fixture.execution_key !== 'TFQA20261214R19A' || fixtureId !== 'TF-RUN-19-TFQA20261214R19A'
    || run?.fixture_id !== fixtureId || qr?.fixture_id !== fixtureId
    || archives.hashes.run.toUpperCase() !== '9BA5C23A3EC648E4AD62B92DD43490DE22485DBA07BDED8775F5C70AFBC692D9'
    || archives.hashes.qr.toUpperCase() !== 'E4B72480F4B1CEF6CF20E0AC114BF2DB3FF7634410511D79AAC435B23F892DAD'
    || qr?.blocker !== 'The Almacén availability API did not verify a fresh active virgin GENERAL/RECEPTION QR for this batch.'
    || !allowedPreReceiptState
    || batchId !== 1 || (runBatchId !== null && batchId !== runBatchId) || !batchCode
    || (runBatchCode && batchCode !== runBatchCode)
    || (qr?.batch_quantity != null && Number(qr.batch_quantity) !== quantity)
    || (qr?.area != null && String(qr.area).toUpperCase() !== 'ALMACEN')
    || String(authorization.role) !== 'ADMIN_ALM' || String(authorization.area) !== 'ALMACEN'
    || Number(authorization.areaId) !== 1
    || !isDeepStrictEqual(run?.material_provenance, materialProvenance)
    || (qrCodes.length && qrCodes.length !== quantity)) {
    return { valid: false, blocker: 'Protected RUN-19 evidence does not bind this exact pre-receipt fixture, target, ADMIN_ALM, and one-QR batch; no new batch will be generated.' };
  }
  return { valid: true, batchId, batchCode, qrCodes, archivedHashes: archives.hashes, targetInstanceId: targetIdentity.instanceId };
}

async function verifyRun19QrBatchReadOnly(batchId, targetIdentity, fixtureMarker, nomenclaturePrefix, quantity, currentUserId, folio, materialId) {
  let client;
  let transactionOpen = false;
  try {
    const protectedEnv = readIndustrialQaEnv();
    client = await openTargetConnection(protectedEnv);
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transactionOpen = true;
    const targetResult = await client.query(`
      SELECT current_database() AS database, current_user AS role,
             host(inet_server_addr()) AS host, inet_server_port() AS port,
             pg_get_userbyid(d.datdba) AS owner,
             (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
             (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
        FROM pg_database d WHERE d.datname=current_database()
    `);
    const observed = targetResult.rows[0];
    if (!observed || observed.database !== targetIdentity.database || observed.role !== 'traceflow_test_disposable_migrator'
      || observed.host !== targetIdentity.host || Number(observed.port) !== Number(targetIdentity.port)
      || observed.owner !== 'traceflow_test_disposable_migrator' || observed.marker !== targetIdentity.marker
      || observed.instance_id !== targetIdentity.instanceId || protectedEnv.DB_TEST_INSTANCE_ID !== targetIdentity.instanceId) {
      return { valid: false, blocker: 'Read-only batch verification did not resolve the exact sealed industrial target.' };
    }
    const batchResult = await client.query(`
      SELECT b.id, b.batch_code, b.quantity, b.notes, b.created_by, a.code AS area_code,
             count(q.id)::int AS qr_count,
             count(q.id) FILTER (WHERE q.is_active IS TRUE AND q.status='UNASSIGNED'
               AND upper(q.purpose) IN ('GENERAL','RECEPTION'))::int AS eligible_count,
             array_agg(q.id ORDER BY q.id) FILTER (WHERE q.id IS NOT NULL) AS qr_ids,
             array_agg(q.qr_code ORDER BY q.id) FILTER (WHERE q.id IS NOT NULL) AS qr_codes,
             array_agg(upper(q.purpose) ORDER BY q.id) FILTER (WHERE q.id IS NOT NULL) AS purposes,
             (SELECT count(*)::int FROM public.traceability_events te
               JOIN public.qr_codes qr ON qr.id=te.qr_code_id
              WHERE qr.batch_id=b.id AND te.event_type='RECEPTION') AS reception_event_count,
             EXISTS (SELECT 1 FROM public.lotes l WHERE l.material_id=$2 AND l.folio=$3) AS folio_already_received
        FROM public.qr_batches b
        JOIN public.areas a ON a.id=b.assigned_area_id
        LEFT JOIN public.qr_codes q ON q.batch_id=b.id
       WHERE b.id=$1
       GROUP BY b.id, b.batch_code, b.quantity, b.notes, b.created_by, a.code
    `, [batchId, materialId, folio]);
    const batch = batchResult.rows[0];
    if (!batch || Number(batch.id) !== Number(batchId) || Number(batch.quantity) !== Number(quantity)
      || Number(batch.qr_count) !== Number(quantity) || Number(batch.eligible_count) !== Number(quantity)
      || String(batch.notes) !== fixtureMarker || String(batch.area_code).toUpperCase() !== 'ALMACEN'
      || Number(batch.created_by) !== Number(currentUserId) || batch.folio_already_received !== false
      || Number(batch.reception_event_count) !== 0
      || !String(batch.batch_code || '').trim()
      || !Array.isArray(batch.qr_codes) || batch.qr_codes.some((code) => !String(code).startsWith(nomenclaturePrefix + '-'))
      || !Array.isArray(batch.purposes) || batch.purposes.some((purpose) => !['GENERAL', 'RECEPTION'].includes(purpose))) {
      return { valid: false, blocker: 'Read-only batch verification did not match exact id/code, TEST_ONLY notes, ALMACEN, quantity, and active virgin QR contract.' };
    }
    return {
      valid: true,
      batch: {
        id: Number(batch.id), batch_code: String(batch.batch_code), quantity: Number(batch.quantity),
        notes: String(batch.notes), area_code: String(batch.area_code).toUpperCase(),
        qr_ids: batch.qr_ids.map(Number), qr_codes: batch.qr_codes.map(String), purposes: batch.purposes,
      },
    };
  } catch {
    return { valid: false, blocker: 'Read-only QR batch verification was unavailable; no batch creation or receipt mutation was attempted.' };
  } finally {
    if (client) {
      if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
      if (client._connected) await client.end().catch(() => {});
    }
  }
}

async function prepareTestOnlyQrLabels(page, runId, fixture, quantity, authorization, targetIdentity, run19Preconditions = null) {
  const fixtureMarker = `TEST_ONLY ${fixture.fixture_id}`;
  const prefixDigest = createHash('sha256').update(fixture.fixture_id).digest('hex').slice(0, 12).toUpperCase();
  const nomenclaturePrefix = `ALM-${runId.replace('-', '')}-${prefixDigest}`;
  let batch;
  let resumeContract = null;
  let createHttpStatus = null;
  let archiveHashes = null;

  if (runId === 'RUN-19') {
    const archives = readProtectedRun19ResumeEvidence();
    const resume = validateProtectedRun19ResumeEvidence(archives, {
      fixture, targetIdentity, authorization, quantity,
      materialProvenance: run19Preconditions?.material_provenance,
    });
    if (!resume.valid) return { blocker: resume.blocker };
    const localState = validateLocalRun19ResumeState(fixture, resume);
    if (!localState.valid) return { blocker: localState.blocker };
    if (quantity !== 1 || !run19Preconditions?.material?.id || !run19Preconditions?.folio) {
      return { blocker: 'RUN-19 resume requires the exact preflight material and folio before any QR operation.' };
    }
    const liveBatch = await verifyRun19QrBatchReadOnly(
      resume.batchId, targetIdentity, fixtureMarker, nomenclaturePrefix, quantity,
      authorization.userId, run19Preconditions.folio, Number(run19Preconditions.material.id),
    );
    if (!liveBatch.valid || liveBatch.batch.batch_code !== resume.batchCode) {
      return { blocker: liveBatch.blocker || 'The live QR batch code differs from the protected RUN-19 artifact.' };
    }
    const available = await readAllAvailableWarehouseQrCodes(page);
    if (available.blocker) return { blocker: available.blocker };
    const tokens = available.items.filter((item) => Number(item.batch_id) === resume.batchId);
    const tokenCheck = verifyAvailableQrTokens(tokens, {
      batchId: resume.batchId, quantity, areaId: authorization.areaId,
      nomenclaturePrefix, expectedQrs: liveBatch.batch.qr_ids.map((id, index) => ({
        id, qr_code: liveBatch.batch.qr_codes[index], purpose: liveBatch.batch.purposes[index], assigned_area_id: Number(authorization.areaId),
      })),
    });
    if (!tokenCheck.valid || !isDeepStrictEqual(tokenCheck.qrs.map(({ id, qr_code, purpose }) => ({ id, qr_code, purpose })),
      liveBatch.batch.qr_ids.map((id, index) => ({ id, qr_code: liveBatch.batch.qr_codes[index], purpose: liveBatch.batch.purposes[index] })))) {
      return { blocker: tokenCheck.blocker || 'The active QR API readback differs from the exact batch QR identities verified read-only.' };
    }
    if (resume.qrCodes.length && resume.qrCodes.some((row) => !liveBatch.batch.qr_codes.includes(String(row.qr_code || '')))) {
      return { blocker: 'The live QR identities differ from those preserved in the protected RUN-19 artifact.' };
    }
    archiveHashes = resume.archivedHashes;
    createHttpStatus = 201;
    batch = {
      id: liveBatch.batch.id,
      batch_code: liveBatch.batch.batch_code,
      quantity: liveBatch.batch.quantity,
      notes: liveBatch.batch.notes,
      assigned_area: { id: authorization.areaId, code: liveBatch.batch.area_code },
    };
    resumeContract = {
      schema_version: 1, resumable: true, receipt_post_attempted: false,
      fixture_id: fixture.fixture_id, fixture_marker: fixtureMarker, nomenclature_prefix: nomenclaturePrefix,
      target_identity: targetIdentity,
      actor: { user_id: Number(authorization.userId), role: authorization.role, area: authorization.area, area_id: Number(authorization.areaId) },
      quantity, create_http_status: 201, generated_quantity: quantity,
      batch: { id: batch.id, batch_code: batch.batch_code, notes: batch.notes, area_code: batch.assigned_area.code, area_id: batch.assigned_area.id },
      expected_qrs: tokenCheck.qrs,
    };
    saveEvidence('RUN-19-QR-PREP', {
      status: 'RESUMING', fixture_id: fixture.fixture_id, actor: authorization,
      qr_batch_created: true, mutation_outcome: 'CONFIRMED', create_http_status: 201,
      qr_batch_id: batch.id, qr_batch_code: batch.batch_code,
      protected_archive_sha256: archiveHashes,
      live_batch_read_only_verified: true, active_endpoint_contract_verified: true,
      resume_contract: resumeContract,
      blocker: 'Resuming only the exact protected partial batch; no new QR batch will be created.',
    });
  } else {
    const existingBatchNamespace = await findExistingTestOnlyQrCodes(page, prefixDigest);
    if (existingBatchNamespace.blocker) return { blocker: existingBatchNamespace.blocker };
    if (existingBatchNamespace.exists) return { blocker: 'A QR batch already exists for this execution key; refusing to reuse or duplicate its fixture namespace.' };

    const payload = { quantity, area_code: 'ALMACEN', nomenclature_prefix: nomenclaturePrefix, notes: fixtureMarker };
    saveEvidence(runId + '-QR-PREP', {
      status: 'PREPARING', fixture_id: fixture.fixture_id, actor: authorization,
      route: 'POST /api/qr/batches', requested_quantity: quantity, area: 'ALMACEN',
      label_route: 'POST /api/qr/:qrCode/print-preview', physical_print_confirmed: false,
    });
    let createResponse;
    try {
      createResponse = await authenticatedPost(page, '/api/qr/batches', payload);
    } catch {
      saveEvidence(runId + '-QR-PREP', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id, actor: authorization,
        blocker: 'The QR batch request was dispatched but its outcome could not be read; it was not retried.', mutation_outcome: 'UNKNOWN',
      });
      throw new Error('QR TEST_ONLY batch creation outcome is unknown; no retry or receipt mutation was attempted.');
    }
    if (createResponse.status !== 201) {
      saveEvidence(runId + '-QR-PREP', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id, actor: authorization,
        create_http_status: createResponse.status, mutation_outcome: 'UNCONFIRMED',
        blocker: 'The existing QR batch route did not return HTTP 201; no retry or receipt mutation was attempted.',
      });
      throw new Error('QR TEST_ONLY batch creation was not confirmed; no retry or receipt mutation was attempted.');
    }
    const created = responseData(createResponse.body);
    batch = created?.batch;
    if (!Number.isSafeInteger(Number(batch?.id)) || Number(created?.generated_quantity) !== quantity
      || String(batch?.notes || '') !== fixtureMarker || String(batch?.assigned_area?.code || '').toUpperCase() !== 'ALMACEN') {
      saveEvidence(runId + '-QR-PREP', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id, actor: authorization,
        create_http_status: createResponse.status, batch_id: Number(batch?.id) || null,
        blocker: 'The confirmed QR batch response did not prove its exact run namespace, area, or quantity.',
      });
      throw new Error('Created QR batch does not match the TEST_ONLY run fixture contract; no receipt mutation was attempted.');
    }
    createHttpStatus = createResponse.status;
    resumeContract = {
      schema_version: 1, resumable: true, receipt_post_attempted: false,
      fixture_id: fixture.fixture_id, fixture_marker: fixtureMarker, nomenclature_prefix: nomenclaturePrefix,
      target_identity: targetIdentity,
      actor: { user_id: Number(authorization.userId), role: authorization.role, area: authorization.area, area_id: Number(authorization.areaId) },
      quantity, create_http_status: 201, generated_quantity: quantity,
      batch: { id: Number(batch.id), batch_code: String(batch.batch_code), notes: String(batch.notes), area_code: 'ALMACEN', area_id: Number(batch.assigned_area.id) },
      expected_qrs: null,
    };
    saveEvidence(runId + '-QR-PREP', {
      status: 'BATCH_VERIFIED', fixture_id: fixture.fixture_id, actor: authorization,
      qr_batch_created: true, mutation_outcome: 'CONFIRMED', create_http_status: createHttpStatus,
      qr_batch_id: Number(batch.id), qr_batch_code: String(batch.batch_code), resume_contract: resumeContract,
    });
  }

  const available = await readAllAvailableWarehouseQrCodes(page);
  if (available.blocker) {
    if (runId !== 'RUN-19') saveEvidence(runId + '-QR-PREP', {
      status: 'PARTIAL', fixture_id: fixture.fixture_id, actor: authorization,
      qr_batch_created: true, mutation_outcome: 'CONFIRMED', create_http_status: createHttpStatus,
      qr_batch_id: Number(batch.id), qr_batch_code: String(batch.batch_code), resume_contract: resumeContract,
      blocker: available.blocker,
    });
    return { blocker: available.blocker };
  }
  const tokens = available.items.filter((item) => Number(item.batch_id) === Number(batch.id));
  const tokenCheck = verifyAvailableQrTokens(tokens, {
    batchId: Number(batch.id), quantity, areaId: authorization.areaId, nomenclaturePrefix,
    expectedQrs: resumeContract.expected_qrs,
  });
  if (!tokenCheck.valid) {
    if (runId !== 'RUN-19') saveEvidence(runId + '-QR-PREP', {
      status: 'PARTIAL', fixture_id: fixture.fixture_id, actor: authorization,
      qr_batch_created: true, mutation_outcome: 'CONFIRMED', create_http_status: createHttpStatus,
      qr_batch_id: Number(batch.id), qr_batch_code: String(batch.batch_code), resume_contract: { ...resumeContract, resumable: false },
      blocker: tokenCheck.blocker,
    });
    return { blocker: tokenCheck.blocker };
  }
  resumeContract = { ...resumeContract, expected_qrs: tokenCheck.qrs };
  if (runId !== 'RUN-19') saveEvidence(runId + '-QR-PREP', {
    status: 'BATCH_VERIFIED', fixture_id: fixture.fixture_id, actor: authorization,
    qr_batch_created: true, mutation_outcome: 'CONFIRMED', create_http_status: createHttpStatus,
    qr_batch_id: Number(batch.id), qr_batch_code: String(batch.batch_code), resume_contract: resumeContract,
  });

  const labels = [];
  for (const token of tokens) {
    const qrCode = String(token.qr_code || '');
    const purpose = String(token.purpose || '').toUpperCase();
    // The endpoint filters is_active=true in its query and intentionally omits is_active from selected columns.
    let previewResponse;
    try {
      previewResponse = await authenticatedPost(page, '/api/qr/' + encodeURIComponent(qrCode) + '/print-preview', { label_size: '62x55' });
    } catch {
      saveEvidence(runId + '-QR-PREP', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id, actor: authorization,
        qr_batch_created: true, mutation_outcome: 'CONFIRMED', create_http_status: createHttpStatus,
        qr_batch_id: Number(batch.id), qr_batch_code: batch.batch_code, resume_contract,
        blocker: 'Thermal label preview was dispatched without a readable response; the same verified batch may be resumed once.',
      });
      throw new Error('Thermal QR label preview outcome is unknown; no new batch or receipt mutation was attempted.');
    }
    const preview = responseData(previewResponse.body);
    const encodedPayload = String(preview?.preview?.encoded_payload || '');
    if (previewResponse.status !== 200 || Number(preview?.summary?.quantity) !== 1
      || String(preview?.preview?.qr_code || '') !== qrCode || !encodedPayload.startsWith('AGY:')) {
      saveEvidence(runId + '-QR-PREP', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id, actor: authorization,
        qr_batch_created: true, mutation_outcome: 'CONFIRMED', create_http_status: createHttpStatus,
        qr_batch_id: Number(batch.id), qr_batch_code: batch.batch_code, resume_contract,
        label_preview_http_status: previewResponse.status,
        blocker: 'Thermal label preview did not verify one encrypted payload per run-scoped QR; the same verified batch may be resumed once.',
      });
      throw new Error('Thermal QR label preview did not verify; no new batch or receipt mutation was attempted.');
    }
    labels.push({
      qrCode, scanPayload: encodedPayload, purpose, label_size: '62x55',
      payload_sha256: createHash('sha256').update(encodedPayload).digest('hex'),
    });
  }

  const evidence = {
    status: 'PREPARED', fixture_id: fixture.fixture_id, actor: authorization,
    create_http_status: createHttpStatus, batch_id: Number(batch.id), batch_code: batch.batch_code,
    batch_quantity: quantity, area: 'ALMACEN', qr_codes: labels.map(({ qrCode, purpose, label_size, payload_sha256 }) => ({ qr_code: qrCode, purpose, label_size, payload_sha256 })),
    labels_previewed: labels.length, physical_print_confirmed: false,
    resume_contract: { ...resumeContract, resumable: false },
    protected_archive_sha256: archiveHashes,
    routes: runId === 'RUN-19'
      ? ['READ ONLY verified protected batch', 'GET /api/qr/identity-requests/available-codes', 'POST /api/qr/:qrCode/print-preview']
      : ['POST /api/qr/batches', 'GET /api/qr/identity-requests/available-codes', 'POST /api/qr/:qrCode/print-preview'],
  };
  saveEvidence(runId + '-QR-PREP', evidence);
  return { batch, labels, evidence };
}

async function findExistingTestOnlyQrCodes(page, prefixDigest) {
  const pageSize = 500;
  let offset = 0;
  let total = null;
  try {
    do {
      const response = await authenticatedGet(page, `/api/qr/identity-requests/available-codes?limit=${pageSize}&offset=${offset}`);
      if (response.status !== 200) return { blocker: 'Authenticated Almacén QR read was unavailable; uniqueness of this TEST_ONLY fixture could not be proved before generation.' };
      const data = responseData(response.body);
      const items = responseItems(response.body);
      const reportedTotal = Number(data?.total);
      if (!Number.isSafeInteger(reportedTotal) || reportedTotal < 0 || items.length > pageSize) {
        return { blocker: 'QR batch pagination did not return a verifiable record count; fixture generation was blocked.' };
      }
      if (items.some((qr) => String(qr.qr_code || '').includes(prefixDigest))) return { exists: true };
      total = reportedTotal;
      if (offset + items.length >= total) break;
      if (!items.length) return { blocker: 'QR batch pagination stopped before all existing namespaces were checked.' };
      offset += items.length;
    } while (offset < total);
  } catch {
    return { blocker: 'Authenticated Almacén QR read failed; uniqueness of this TEST_ONLY fixture could not be proved before generation.' };
  }
  return { exists: false };
}

test('Runner contract enumerates RUN-01..20 without treating catalog checks as industrial runs', async ({}, testInfo) => {
  const validation = validateRunCatalog();
  if (!validation.valid) throw new Error('Industrial run catalog contract failed: ' + validation.errors.join(' '));
  const catalogEvidence = buildRunCatalogEvidence();
  if (catalogEvidence.catalog_status !== 'VALID') throw new Error('Industrial run catalog evidence projection failed closed.');
  saveEvidence('RUN-CATALOG', catalogEvidence);
  testInfo.annotations.push({ type: 'runner-contract', description: 'Catalog validation only; no industrial scenario ran.' });
});

async function loginThroughForm(page, account, expectedRoles = ['SUPERVISOR_EXTRUSION']) {
  await page.goto(new URL('/login', frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  const loginResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).origin === apiOrigin
    && new URL(response.url()).pathname === loginPath);
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginResponsePromise;
  const body = await response.json().catch(() => ({}));
  if (response.status() !== 200) {
    const publicMessage = String(body?.message || body?.error?.message || '').replaceAll(account.username, '[account]').replaceAll(account.password, '[secret]').slice(0, 160);
    throw new Error('Synthetic authentication failed through the real form with HTTP ' + response.status() + (publicMessage ? ': ' + publicMessage : '.') );
  }
  const payload = body?.data || body;
  const user = payload?.user;
  if (!user || !payload?.token) throw new Error('The real login response did not contain an authenticated user.');
  const role = String(typeof user.role === 'string' ? user.role : user.role?.code || user.role?.name || '').toUpperCase();
  if (!expectedRoles.includes(role)) throw new Error('Authenticated account role is outside the scenario allowlist.');
  return {
    id: Number(user.id),
    role,
    areaId: Number(user.area?.id || user.areaId || user.role?.area?.id || 0) || null,
    areaCode: String(user.area?.code || user.role?.area?.code || '').toUpperCase(),
  };
}

test('QA industrial actors authenticate through the real form in independent contexts', async ({ browser, request }, testInfo) => {
  await assertDisposableTarget(request);
  let accounts;
  try {
    accounts = loadIndustrialAccounts();
  } catch {
    await requireExpectedState(testInfo, 'AUTH-MATRIX', 'Protected synthetic profile credentials are unavailable; no authentication checks ran.', { status: 'BLOCKED' });
  }
  if (accounts.length !== 13) throw new Error('The industrial QA account set must contain twelve area profiles and the authorized alternate Extrusion supervisor.');
  const authenticated = [];
  for (let index = 0; index < accounts.length; index += 1) {
    const account = accounts[index];
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const user = await loginThroughForm(page, account, [account.role]);
      if (user.areaCode !== account.area) throw new Error('Authenticated user resolved to a different area for account index ' + (index + 1) + '.');
      const userList = await authenticatedGet(page, '/api/users');
      const areaAdmin = ['ADMIN_TELARES', 'ADMIN_LAMINADO', 'ADMIN_GLOBO', 'ADMIN_CORTE'].includes(user.role);
      if (areaAdmin && userList.status !== 200) throw new Error('Authorized area administrator could not list users in its own area (HTTP ' + userList.status + ').');
      if (!areaAdmin && userList.status !== 403) throw new Error('Non-admin synthetic role was not denied user administration (HTTP ' + userList.status + ').');
      const listedUsers = areaAdmin ? responseItems(userList.body) : [];
      const crossAreaUsers = listedUsers.filter((row) => row.role?.area?.code && String(row.role.area.code).toUpperCase() !== user.areaCode);
      if (crossAreaUsers.length) throw new Error('Area administrator received user records outside its own area.');
      authenticated.push({ index: index + 1, role: user.role, area: user.areaCode, authenticated: true, users_http_status: userList.status, area_scope_enforced: areaAdmin ? crossAreaUsers.length === 0 : null });
    } finally {
      await context.close();
    }
  }
  saveEvidence('AUTH-MATRIX', { status: 'PASS', accounts_authenticated: authenticated.length, accounts: authenticated, browser: 'Edge/Chromium headless', interface: 'real login form' });
  testInfo.annotations.push({ type: 'evidence', description: '13 independent real-form authentications; no session data retained.' });
});
async function readActiveSession(page) {
  return page.evaluate(async ({ apiOrigin, activeSessionPath }) => {
    const token = localStorage.getItem('auth_token');
    const response = await fetch(apiOrigin + activeSessionPath, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
    const body = await response.json().catch(() => null);
    const session = body?.data || null;
    const queues = session?.summary?.active_mixes_to_transfer || [];
    const handoffs = session?.summary?.mixture_handoffs_in || [];
    const massBalances = session?.summary?.mass_balance_by_extruder || [];
    return {
      http_status: response.status,
      session: session ? {
        id: Number(session.id),
        shift_date: String(session.shift_date || '').slice(0, 10),
        shift_code: String(session.shift_code || ''),
        supervisor_id: Number(session.supervisor_id),
        status: String(session.status || ''),
        handoff_ready: Boolean(session.handoff_ready_at),
        pending_schedule_present: Boolean(session.schedule?.pending_schedule),
        prepared_mix_kg: Number(session.summary?.prepared_mix_kg || 0),
        queued_mixes: Number(session.summary?.queued_mixes || 0),
        production_entries: Number(session.summary?.production_entries || 0),
        mixture_consumed_kg: Number(session.summary?.mixture_consumed_kg || 0),
        scrap_records: Number(session.summary?.scrap_records || 0),
        pending_extruder_closures: Array.isArray(session.summary?.pending_extruder_closures) ? session.summary.pending_extruder_closures : [],
        mass_balance_by_extruder: massBalances.map((row) => ({
          extruder_id: Number(row.extruder_id),
          basis: String(row.basis || ''),
          formula_version: String(row.formula_version || ''),
          opening_mixture_kg: Number(row.opening_mixture_kg),
          loaded_mixture_kg: Number(row.loaded_mixture_kg),
          mixture_input_kg: Number(row.mixture_input_kg),
          closing_remnant_kg: Number(row.closing_remnant_kg),
          good_output_kg: Number(row.good_output_kg),
          consumed_mixture_kg: Number(row.consumed_mixture_kg),
          consumed_input_kg: Number(row.consumed_input_kg),
          theoretical_scrap_kg: Number(row.theoretical_scrap_kg),
          actual_scrap_kg: Number(row.actual_scrap_kg),
          variance_kg: Number(row.variance_kg),
        })).sort((a, b) => a.extruder_id - b.extruder_id),
        queues: queues.map((row) => ({
          queue_id: Number(row.queue_id),
          extruder_id: Number(row.extruder_id),
          preparation_id: row.process_preparation_id == null ? null : Number(row.process_preparation_id),
          status: String(row.queue_status || ''),
          formula_code: String(row.formula_code || ''),
          mixture_qr: String(row.mixture_qr || ''),
          balance_kg: Number(row.expected_remaining_kg),
        })).sort((a, b) => a.queue_id - b.queue_id),
        handoffs_in: handoffs.map((row) => ({
          queue_id: Number(row.queue_id),
          balance_kg: Number(row.remaining_balance_kg),
          status: String(row.status || ''),
        })).sort((a, b) => a.queue_id - b.queue_id),
      } : null,
    };
  }, { apiOrigin, activeSessionPath });
}

async function readRun16QueueMassBalances(page, queues) {
  const results = await Promise.all(queues.map(async (queue) => {
    const response = await authenticatedGet(page, '/api/extrusion/mass-balance/' + encodeURIComponent(queue.mixture_qr));
    const record = responseData(response.body);
    return {
      queue_id: queue.queue_id,
      mixture_qr: queue.mixture_qr,
      http_status: response.status,
      preparation_id: Number(record?.preparation_id || 0),
      batch_size_kg: Number(record?.batch_size_kg),
      good_output_kg: Number(record?.good_output_kg),
      actual_scrap_kg: Number(record?.actual_scrap_kg),
      remaining_mixture_kg: Number(record?.remaining_mixture_kg),
      unexplained_variance_kg: Number(record?.unexplained_variance_kg),
      scrap_records_count: Number(record?.scrap_records_count),
    };
  }));
  return results.sort((a, b) => a.queue_id - b.queue_id);
}

function assertRun16MassBalance({ state, queueBalances, fixtureEvidence, requireClosure = true }) {
  if (state.http_status !== 200 || !state.session || state.session.prepared_mix_kg !== 500
    || state.session.queued_mixes !== 2 || state.session.production_entries !== 0
    || state.session.mixture_consumed_kg !== 0 || state.session.scrap_records !== 0
    || state.session.queues.some((row) => row.extruder_id !== 1)
    || queueBalances.length !== 2 || queueBalances.some((row) => row.http_status !== 200
      || row.preparation_id !== fixtureEvidence.preparationId || row.batch_size_kg !== 250
      || row.good_output_kg !== 0 || row.actual_scrap_kg !== 0 || row.remaining_mixture_kg !== 250
      || row.unexplained_variance_kg !== 0 || row.scrap_records_count !== 0)) {
    throw new Error('RUN-16 failed mass balance, unchanged two-queue custody, zero-consumption or no-duplicate-consumption verification.');
  }
  const closure = state.session.mass_balance_by_extruder.find((row) => row.extruder_id === 1);
  if (!closure && !requireClosure) return null;
  if (!closure || closure.basis !== 'QUEUE_AND_HANDOFF_SNAPSHOTS'
    || closure.opening_mixture_kg !== 0 || closure.loaded_mixture_kg !== 500 || closure.mixture_input_kg !== 500
    || closure.closing_remnant_kg !== 500 || closure.good_output_kg !== 0 || closure.consumed_mixture_kg !== 0
    || closure.consumed_input_kg !== 0 || closure.theoretical_scrap_kg !== 0
    || closure.actual_scrap_kg !== 0 || closure.variance_kg !== 0) {
    throw new Error('RUN-16 persisted closure snapshot does not reconcile 500 kg input, 500 kg remnant and zero consumption/scrap/variance.');
  }
  if (state.session.pending_extruder_closures.length !== 0) {
    throw new Error('RUN-16 mass closure did not release the only fixture extruder closure precondition.');
  }
  return closure;
}

function sameQueueBalances(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function initialHandoffBlocker(state, outgoingUserId) {
  if (state.http_status !== 200) return 'The authenticated active-session read did not return HTTP 200.';
  const session = state.session;
  if (!session || session.id === 86 || session.supervisor_id !== outgoingUserId || session.status !== 'ABIERTO' || session.handoff_ready) {
    return 'No fresh open RUN-16 session owned by the authenticated outgoing supervisor is available.';
  }
  if (session.pending_schedule_present) return 'A pending shift schedule exists; RUN-16 is blocked because its promotion path deletes that setting and DELETE is outside the approved runtime ACL.';
  if (session.queues.length !== 2 || session.queues.some((row) => row.queue_id === 483 || row.queue_id === 484 || row.preparation_id === 42
    || !row.mixture_qr || row.balance_kg !== run16ExpectedContainerKg)) {
    return 'RUN-16 requires two fresh 250 kg queues; historical session/queue fixtures are not accepted.';
  }
  if (session.queues.reduce((sum, row) => sum + row.balance_kg, 0) !== 500) return 'The recorded mixture balance is not exactly 500 kg.';
  return null;
}

function outgoingSessionBlocker(state, outgoingUserId) {
  if (state.http_status !== 200) return 'The authenticated active-session read did not return HTTP 200.';
  const session = state.session;
  if (!session || session.id === 86 || session.supervisor_id !== outgoingUserId || session.status !== 'ABIERTO' || session.handoff_ready) {
    return 'No fresh open RUN-16 session owned by the authenticated outgoing supervisor is available.';
  }
  if (session.pending_schedule_present) return 'A pending shift schedule exists; RUN-16 is blocked because its promotion path deletes that setting and DELETE is outside the approved runtime ACL.';
  return null;
}

async function readRun16FixtureEvidence(page, session, fixture) {
  try {
    getRun16FixtureContract(fixture);
  } catch (error) {
    return { valid: false, errors: [error.message], bindings: [] };
  }
  const historyResponse = await authenticatedGet(page, '/api/extrusion/mix-history?limit=500&sort=DESC');
  if (historyResponse.status !== 200) {
    return { valid: false, errors: ['The authenticated read-only preparation history did not return HTTP 200.'], bindings: [] };
  }
  const preparations = responseItems(historyResponse.body);
  const queueEvidence = await Promise.all((session?.queues || []).map(async (queue) => {
    const response = await authenticatedGet(page, '/api/extrusion/mix/containers/' + encodeURIComponent(queue.mixture_qr));
    return { queue_id: queue.queue_id, http_status: response.status, record: responseData(response.body) };
  }));
  return validateRun16FixtureBinding({ fixture, session, preparations, containers: queueEvidence });
}

async function readRun16AcceptanceWindow(page, session) {
  const response = await authenticatedGet(page, '/api/extrusion/shifts/schedule');
  if (response.status !== 200) {
    return { valid: false, reason: 'The incoming supervisor could not read the configured schedule before the outgoing close.' };
  }
  return validateRun16AcceptanceWindow({ session, schedule: responseData(response.body), now: new Date() });
}

async function requireExpectedState(testInfo, runId, reason, details) {
  saveEvidence(runId, { status: 'BLOCKED', reason, ...details });
  testInfo.annotations.push({ type: 'blocked', description: reason });
  test.skip(true, reason);
}

async function authenticatedGet(page, apiPath) {
  return page.evaluate(async ({ apiOrigin, apiPath }) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(new URL(apiPath, apiOrigin).toString(), {
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token },
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { apiOrigin, apiPath });
}

function responseData(body) {
  let value = body;
  for (let depth = 0; depth < 3 && value && !Array.isArray(value) && value.data !== undefined; depth += 1) {
    value = value.data;
  }
  return value;
}

function responseItems(body) {
  const value = responseData(body);
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'rows', 'records']) {
    if (Array.isArray(value?.[key])) return value[key];
  }
  return [];
}

async function authenticatedPost(page, apiPath, payload) {
  return page.evaluate(async ({ apiOrigin, apiPath, payload }) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(new URL(apiPath, apiOrigin).toString(), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { apiOrigin, apiPath, payload });
}
async function readReceiptSnapshot(page, materialId, folio, expectedQrCode = null) {
  const [inventoryResponse, lotsResponse] = await Promise.all([
    authenticatedGet(page, '/api/warehouse/inventory?material_id=' + encodeURIComponent(materialId) + '&limit=1000'),
    authenticatedGet(page, '/api/warehouse/inventory/' + encodeURIComponent(materialId) + '/lotes'),
  ]);
  if (inventoryResponse.status !== 200 || lotsResponse.status !== 200) {
    throw new Error('Authenticated read APIs could not verify the receipt inventory snapshot.');
  }
  const inventoryRows = responseItems(inventoryResponse.body);
  const lots = responseItems(lotsResponse.body);
  const materialRows = inventoryRows.filter((row) => Number(row.material_id) === Number(materialId) && row.inventory_source !== 'SILO');
  const warehouseKg = materialRows.reduce((sum, row) => sum + Number(row.warehouse_amount ?? row.amount ?? 0), 0);
  const matchingLots = lots.filter((row) => String(row.folio || '') === folio);
  const persistedLots = await Promise.all(matchingLots.map(async (row) => {
    const lot = row?.dataValues || row;
    const lotId = Number(lot.id);
    const lotQrId = Number(lot.qr_id || lot.qr_code?.id || lot.qrCode?.id) || null;
    if (!Number.isInteger(lotId) || lotId <= 0 || !lotQrId) {
      throw new Error('The read-only lot snapshot did not contain a persisted lot and QR identity.');
    }
    const detailResponse = await authenticatedGet(page, '/api/warehouse/lotes/' + encodeURIComponent(lotId));
    if (detailResponse.status !== 200) {
      throw new Error('The authorized read-only lot detail API could not verify persisted traceability (HTTP ' + detailResponse.status + ').');
    }
    const detail = responseData(detailResponse.body);
    const detailedLot = detail?.lote?.dataValues || detail?.lote;
    const detailQrId = Number(detailedLot?.qr_id || detailedLot?.qr_code?.id || detailedLot?.qrCode?.id) || null;
    const detailQrCode = String(detailedLot?.qr_code?.qr_code || detailedLot?.qrCode?.qr_code || '');
    const events = Array.isArray(detail?.events) ? detail.events : [];
    if (Number(detailedLot?.id) !== lotId || detailQrId !== lotQrId
      || (expectedQrCode && detailQrCode !== expectedQrCode)) {
      throw new Error('The authorized lot detail response did not match the read-only lot and QR identities.');
    }
    return {
      id: lotId,
      available_amount: Number(lot.available_amount ?? lot.availableAmount ?? 0),
      qr_id: lotQrId,
      reception_events: events.filter((event) => event.event_type === 'RECEPTION').length,
    };
  }));
  return { warehouse_kg: Number(warehouseKg.toFixed(6)), matching_lots: persistedLots };
}

function sameSnapshot(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameReceiptInventorySnapshot(left, right) {
  return Number(left?.warehouse_kg) === Number(right?.warehouse_kg);
}

async function readRun19Preconditions(page, observerPage, areaId, folio) {
  const [materialsResponse, locationsResponse] = await Promise.all([
    authenticatedGet(page, '/api/materials?pageSize=10000&limit=1000'),
    authenticatedGet(page, '/api/locations?pageSize=10000&limit=1000'),
  ]);
  if ([materialsResponse, locationsResponse].some((response) => response.status !== 200)) {
    return { blocker: 'The authenticated TEST_ONLY Almacén administrator cannot read the material and location preconditions.' };
  }

  const materialResolution = resolveRunTestOnlyMaterial('RUN-19', responseItems(materialsResponse.body));
  if (materialResolution.blocker) return materialResolution;
  const { material, material_provenance } = materialResolution;

  const folioLotsResponse = await authenticatedGet(observerPage, '/api/warehouse/inventory/' + encodeURIComponent(material.id) + '/lotes');
  if (folioLotsResponse.status !== 200) {
    return { blocker: 'The read-only lot API could not prove the RUN-19 folio is fresh before QR payload preview.' };
  }
  if (responseItems(folioLotsResponse.body).some((row) => String(row.folio || '') === folio)) {
    return { blocker: 'The run-scoped RUN-19 folio already exists; QR preview and receipt mutation were not attempted.' };
  }

  const locations = responseItems(locationsResponse.body);
  const location = locations.find((item) => item.is_active !== false && (!item.area_id || Number(item.area_id) === Number(areaId)));
  if (!location) return { blocker: 'No active Almacén location is available for the authorized receipt.' };
  return { material, location, folio, material_provenance, qr_batch_created: false };
}

async function readRun18Preconditions(page, observerPage, areaId, fixture) {
  const [materialsResponse, locationsResponse] = await Promise.all([
    authenticatedGet(page, '/api/materials?pageSize=10000&limit=1000'),
    authenticatedGet(page, '/api/locations?pageSize=10000&limit=1000'),
  ]);
  if ([materialsResponse, locationsResponse].some((response) => response.status !== 200)) {
    return { blocker: 'Read-only APIs did not expose the dedicated TEST_ONLY material and active Almacén location.' };
  }

  const materialResolution = resolveRunTestOnlyMaterial('RUN-18', responseItems(materialsResponse.body));
  if (materialResolution.blocker) return materialResolution;
  const { material, material_provenance } = materialResolution;

  const location = responseItems(locationsResponse.body).find((item) => item.is_active !== false
    && (!item.area_id || Number(item.area_id) === Number(areaId)));
  if (!location) return { blocker: 'No active Almacén location is available for both independent receipts.' };
  const operations = [0, 1].map((index) => ({
    operation_key: `${fixture.fixture_id}-${index === 0 ? 'A' : 'B'}`,
    folio: `${fixture.fixture_id}-${index === 0 ? 'A' : 'B'}`,
    quantity_kg: 1,
    qrCode: null,
    scanPayload: null,
    qr_fingerprint: null,
  }));
  const beforeSnapshots = await Promise.all(operations.map((operation) => readReceiptSnapshot(observerPage, Number(material.id), operation.folio, operation.scanPayload)));
  if (beforeSnapshots.some((snapshot) => snapshot.matching_lots.length !== 0)) {
    return { blocker: 'A run-scoped RUN-18 folio already exists; refusing to reuse fixture identities.' };
  }
  if (beforeSnapshots.some((snapshot) => snapshot.warehouse_kg !== beforeSnapshots[0].warehouse_kg)) {
    return { blocker: 'The read-only initial inventory snapshots disagree; no concurrent receipts were submitted.' };
  }
  return {
    material,
    location,
    operations,
    before: { warehouse_kg: beforeSnapshots[0].warehouse_kg },
    diagnostics: {
      fixture_preflight: 'read-only material, location, stock and folio checks passed; QR generation remains gated by the protected ADMIN_ALM and live permission check',
      material_provenance,
    },
    material_provenance,
  };
}

async function prepareWarehouseReceiptForm(page, operation, material, location) {
  const locationLabel = [location.code, location.name].filter(Boolean).join(' - ');
  const materialCode = String(material.internal_code || material.material_code?.code || material.code);
  const materialLabel = (material.category?.code ? material.category.code + ' ' : '') + materialCode + ' - ' + material.name;
  await page.goto(new URL('/warehouse/receive?qr=' + encodeURIComponent(operation.scanPayload), frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(operation.qrCode, { exact: true })).toBeVisible({ timeout: 15000 });
  await page.getByText('Buscar por código o nombre...', { exact: true }).click();
  await page.getByPlaceholder('Buscar por código, nombre o descripción...').first().fill(materialCode);
  await page.getByText(materialLabel, { exact: true }).click();
  await expect(page.getByPlaceholder('Ej. FAC-2023-001')).toBeVisible({ timeout: 15000 });
  await page.getByText('Seleccionar localidad...', { exact: true }).click();
  await page.getByText(locationLabel, { exact: true }).click();
  await page.getByPlaceholder('Ej. FAC-2023-001').fill(operation.folio);
  await page.getByPlaceholder('Ej. 1000').fill('1');
  await page.getByPlaceholder('Ej. 25').fill('1');
  await page.getByPlaceholder('Ej. 12.50').fill('0');
  const saveButton = page.getByRole('button', { name: 'Guardar Material', exact: true });
  await expect(saveButton).toBeEnabled();
  return saveButton;
}

function createTwoRequestBarrier(timeoutMs = 15000) {
  let arrived = 0;
  let state = 'WAITING';
  let resolveBarrier;
  const promise = new Promise((resolve) => { resolveBarrier = resolve; });
  const timer = setTimeout(() => {
    if (state !== 'WAITING') return;
    state = 'TIMED_OUT';
    resolveBarrier(false);
  }, timeoutMs);
  return {
    arrive() {
      if (state === 'WAITING' && ++arrived === 2) {
        state = 'RELEASED';
        clearTimeout(timer);
        resolveBarrier(true);
      }
      return promise;
    },
    close() {
      clearTimeout(timer);
    },
  };
}

function receiptRequestContract(payload, operation) {
  const finiteNumber = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
  return {
    fields: Object.keys(payload || {}).sort(),
    qr_code_value_present: typeof payload?.qr_code_value === 'string' && payload.qr_code_value.trim().length > 0,
    qr_fingerprint: typeof payload?.qr_code_value === 'string' && payload.qr_code_value
      ? createHash('sha256').update(payload.qr_code_value).digest('hex') : null,
    material_id: finiteNumber(payload?.material_id),
    location_id: finiteNumber(payload?.location_id),
    unit_id: finiteNumber(payload?.unit_id),
    quantity: finiteNumber(payload?.quantity),
    presentation_quantity: finiteNumber(payload?.presentation_quantity),
    presentation_unit_present: typeof payload?.presentation_unit === 'string' && payload.presentation_unit.trim().length > 0,
    folio_matches_operation: payload?.folio === operation?.folio,
    unit_cost: finiteNumber(payload?.unit_cost),
    total_cost: finiteNumber(payload?.total_cost),
  };
}

function receiptValidationContract(body) {
  const errors = body?.errors && typeof body.errors === 'object' ? body.errors : {};
  return {
    response_kind: body?.message === 'Error de validación de datos' ? 'DTO_VALIDATION' : 'NON_DTO_RESPONSE',
    validation_fields: Object.keys(errors).filter((field) => field !== '_errors').sort(),
  };
}
async function executeRun16Handoff({ page, browser, request }, testInfo) {
  if (process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE !== 'RUN-16' || process.env.TRACEFLOW_RUN16_EXECUTION_KEY !== 'TFQA-20261214-A') {
    throw new Error('RUN-16 resume requires its exact historical execution key and exclusive write lease.');
  }
  const historicalFile = path.join(localDataDir, 'TraceFlow', 'qa-industrial-run-evidence', 'TFQA-20261214-A-attempt7', 'run-16.json');
  const historicalStat = fs.lstatSync(historicalFile);
  if (!historicalStat.isFile() || historicalStat.isSymbolicLink()) throw new Error('Invalid RUN-16 historical evidence file.');
  const historicalBytes = fs.readFileSync(historicalFile);
  if (createHash('sha256').update(historicalBytes).digest('hex') !== 'ccedffe62f22e51f0193506cb4305c017c3d33bc8c1fa03b5f1cbc74d92029ce') {
    throw new Error('RUN-16 historical evidence hash mismatch.');
  }
  const historical = JSON.parse(historicalBytes.toString('utf8'));
  if (historical.status !== 'PARTIAL' || historical.fixture_id !== 'TF-RUN-16-TFQA-20261214-A' ||
      historical.closure_request?.actual_scrap_weight_kg !== 0 || !historical.closure_mass_balance || !historical.current_session?.session) {
    throw new Error('RUN-16 historical closure evidence is incomplete.');
  }
  await assertDisposableTarget(request);
  const executionKey = process.env.TRACEFLOW_RUN16_EXECUTION_KEY;
  if (!executionKey) {
    await requireExpectedState(testInfo, 'RUN-16', 'A stable execution key matching an independently prepared RUN-16 fixture is required; the runner will not generate one.', {
      status: 'BLOCKED', fixture_setup_status: 'BLOCKED', fixture_setup_blocker: RUN16_FIXTURE_PREPARATION_BLOCKER,
    });
  }
  const run16Fixture = createRunFixtureIdentity('RUN-16', executionKey);
  let accounts;
  try { accounts = loadRun16SupervisorAccounts(); }
  catch {
    await requireExpectedState(testInfo, 'RUN-16', 'Protected synthetic supervisor credentials are unavailable.', {
      status: 'BLOCKED', fixture_id: run16Fixture.fixture_id, fixture_setup_blocker: RUN16_FIXTURE_PREPARATION_BLOCKER,
    });
  }
  const outgoingUser = await loginThroughForm(page, accounts.outgoing, ['SUPERVISOR_EXTRUSION']);
  let initial = await readActiveSession(page);
  const historicalSession = historical.current_session.session;
  if (initial.http_status !== 200 || !initial.session || initial.session.id !== historicalSession.id ||
      initial.session.shift_date !== historicalSession.shift_date || initial.session.shift_code !== historicalSession.shift_code ||
      initial.session.supervisor_id !== historicalSession.supervisor_id || initial.session.status !== 'ABIERTO' || !initial.session.handoff_ready ||
      !sameQueueBalances(initial.session.queues, historicalSession.queues) ||
      !sameQueueBalances(initial.session.mass_balance_by_extruder, historicalSession.mass_balance_by_extruder)) {
    throw new Error('RUN-16 resume refused: the historical session must already be handoff-ready with unchanged queues and closure.');
  }
  if (initial.session.supervisor_id !== outgoingUser.id || initial.session.pending_schedule_present) {
    throw new Error('RUN-16 resume refused: outgoing identity or schedule changed.');
  }
  const fixtureSetupEvidence = null;
  const fixtureProof = await readRun16FixtureEvidence(page, initial.session, run16Fixture);
  if (!sameQueueBalances(fixtureProof.bindings, historical.fixture_bindings)) {
    throw new Error('RUN-16 resume refused: live fixture bindings differ from the historical closure.');
  }
  if (!fixtureProof.valid) await requireExpectedState(testInfo, 'RUN-16', 'The active TEST_ONLY formula, preparations, queues and mixture QR records could not be bound to this unique execution key.', {
    status: 'BLOCKED', fixture_id: run16Fixture.fixture_id, fixture_setup_status: 'BLOCKED',
    fixture_setup_blocker: RUN16_FIXTURE_PREPARATION_BLOCKER, fixture_binding_errors: fixtureProof.errors,
  });
  const fixtureEvidence = { preparationId: fixtureProof.bindings[0]?.preparation_id };
  const queueBalancesBefore = await readRun16QueueMassBalances(page, initial.session.queues);
  const persistedClosure = assertRun16MassBalance({ state: initial, queueBalances: queueBalancesBefore, fixtureEvidence });
  if (!sameQueueBalances(persistedClosure, historical.closure_mass_balance)) {
    throw new Error('RUN-16 resume refused: the live closure is not the historically evidenced closure.');
  }

  const incomingContext = await browser.newContext();
  try {
    const incomingPage = await incomingContext.newPage();
    const incomingUser = await loginThroughForm(incomingPage, accounts.incoming, ['SUPERVISOR_EXTRUSION']);
    if (incomingUser.id === outgoingUser.id) throw new Error('Incoming and outgoing supervisors resolved to the same user.');

    const closure = assertRun16MassBalance({ state: initial, queueBalances: queueBalancesBefore, fixtureEvidence });
    const closurePost = null;
    const queueBalancesAfterClosure = await readRun16QueueMassBalances(page, initial.session.queues);
    const postClosureFixtureProof = await readRun16FixtureEvidence(page, initial.session, run16Fixture);
    if (!postClosureFixtureProof.valid || !sameQueueBalances(fixtureProof.bindings.map((row) => ({ queue_id: row.queue_id, balance_kg: row.balance_kg })),
      postClosureFixtureProof.bindings.map((row) => ({ queue_id: row.queue_id, balance_kg: row.balance_kg })))) {
      throw new Error('RUN-16 traceability binding or queue identities changed during the 0 kg closure.');
    }
    assertRun16MassBalance({ state: initial, queueBalances: queueBalancesAfterClosure, fixtureEvidence });
    await industrialSetupContract.industrialGlobalSetup();

    const acceptanceWindow = await readRun16AcceptanceWindow(incomingPage, initial.session);
    if (!acceptanceWindow.valid) {
      saveEvidence('RUN-16', {
        status: 'PARTIAL', fixture_id: run16Fixture.fixture_id, fixture_setup_status: fixtureSetupEvidence ? 'COMMITTED' : 'REUSED',
        fixture_setup_evidence: fixtureSetupEvidence, fixture_bindings: postClosureFixtureProof.bindings,
        closure_request: closurePost ? { ...closurePost, actual_scrap_weight_kg: 0, purpose: 'SYNTHETIC_TEST_ONLY; NOT A PHYSICAL WEIGHING' } : null,
        closure_mass_balance: closure, queue_balances_before: queueBalancesBefore, queue_balances_after: queueBalancesAfterClosure,
        current_session: initial, acceptance_window: 'NOT_OPEN', blocker: acceptanceWindow.reason,
      });
      testInfo.annotations.push({ type: 'partial', description: 'Fixture, zero-kg TEST_ONLY reconciliation, traceability and 500 kg mass balance verified; incoming shift window remains closed.' });
      test.skip(true, acceptanceWindow.reason);
    }

    const ready = await readActiveSession(page);
    if (ready.http_status !== 200 || ready.session?.id !== initial.session.id || !ready.session.handoff_ready ||
        !sameQueueBalances(initial.session.queues, ready.session.queues) ||
        !sameQueueBalances(initial.session.mass_balance_by_extruder, ready.session.mass_balance_by_extruder)) {
      throw new Error('RUN-16 resume refused: persisted readiness or closure changed.');
    }

    const entryResponsePromise = incomingPage.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).origin === apiOrigin && new URL(response.url()).pathname === '/api/extrusion/shifts/session/entry', { timeout: 20000 });
    await incomingPage.goto(new URL('/extrusion/shifts', frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
    const entryResponse = await entryResponsePromise;
    if (entryResponse.status() !== 200) throw new Error('Incoming shift screen entry returned HTTP ' + entryResponse.status() + '; no acceptance was sent.');
    const entry = responseData(await entryResponse.json());
    if (Number(entry?.session?.id) !== initial.session.id || !entry?.session?.handoff_ready_at ||
        entry?.suggested_shift?.can_start !== true || entry.suggested_shift.shift_date !== acceptanceWindow.suggested.shift_date ||
        entry.suggested_shift.shift_code !== acceptanceWindow.suggested.shift_code) {
      throw new Error('Incoming shift screen did not confirm the same ready session and approved acceptance window.');
    }
    await expect(incomingPage.getByRole('heading', { name: 'Recibir turno y confirmar saldos' })).toBeVisible();
    const takeShiftButton = incomingPage.getByRole('button', { name: 'Confirmar y tomar turno', exact: true });
    if (!(await takeShiftButton.isEnabled())) throw new Error('The incoming UI did not enable acceptance after its configured window passed the preventive preflight.');
    const finalWindow = await readRun16AcceptanceWindow(incomingPage, initial.session);
    if (!finalWindow.valid || !sameQueueBalances(finalWindow.suggested, acceptanceWindow.suggested)) {
      throw new Error('RUN-16 acceptance window changed; no acceptance was sent.');
    }
    const openResponsePromise = incomingPage.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).origin === apiOrigin
      && new URL(response.url()).pathname === '/api/extrusion/shifts/session/open');
    await takeShiftButton.click();
    const openResponse = await openResponsePromise;
    if (openResponse.status() !== 201) throw new Error('The real UI did not persist the incoming supervisor shift.');
    await incomingPage.reload({ waitUntil: 'domcontentloaded' });
    const accepted = await readActiveSession(incomingPage);
    const handoffBalances = accepted.session?.handoffs_in || [];
    const expectedHandoffs = initial.session.queues.map((row) => ({ queue_id: row.queue_id, balance_kg: row.balance_kg, status: 'RECIBIDO' })).sort((a, b) => a.queue_id - b.queue_id);
    if (accepted.http_status !== 200 || !accepted.session || accepted.session.supervisor_id !== incomingUser.id
      || accepted.session.id === initial.session.id || accepted.session.id === 86
      || !sameQueueBalances(initial.session.queues, accepted.session.queues)
      || !sameQueueBalances(expectedHandoffs, handoffBalances)) {
      saveEvidence('RUN-16', { status: 'PARTIAL', fixture_id: run16Fixture.fixture_id, fixture_bindings: postClosureFixtureProof.bindings, readiness_source: 'PERSISTED_READBACK', close_http_status: null, open_http_status: openResponse.status(), before: initial, after_ready: ready, after_acceptance: accepted });
      throw new Error('Incoming custody, active queue balances, or persisted handoff rows did not reconcile.');
    }
    const acceptedFixtureProof = await readRun16FixtureEvidence(incomingPage, accepted.session, run16Fixture);
    const acceptedQueueBalances = await readRun16QueueMassBalances(incomingPage, accepted.session.queues);
    if (!acceptedFixtureProof.valid || acceptedQueueBalances.some((row) => row.remaining_mixture_kg !== 250
      || row.good_output_kg !== 0 || row.actual_scrap_kg !== 0 || row.unexplained_variance_kg !== 0)) {
      saveEvidence('RUN-16', { status: 'PARTIAL', fixture_id: run16Fixture.fixture_id, fixture_bindings: acceptedFixtureProof.bindings, before: initial, after_ready: ready, after_acceptance: accepted, accepted_queue_mass_balances: acceptedQueueBalances });
      throw new Error('Post-handoff QR traceability or the two 250 kg container balances did not reconcile.');
    }
    await industrialSetupContract.industrialGlobalSetup();
    saveEvidence('RUN-16', {
      status: 'PASS', fixture_id: run16Fixture.fixture_id, fixture_setup_status: fixtureSetupEvidence ? 'COMMITTED' : 'REUSED',
      fixture_setup_evidence: fixtureSetupEvidence, fixture_bindings: acceptedFixtureProof.bindings,
      closure_request: closurePost ? { ...closurePost, actual_scrap_weight_kg: 0, purpose: 'SYNTHETIC_TEST_ONLY; NOT A PHYSICAL WEIGHING' } : null,
      closure_mass_balance: closure, accepted_queue_mass_balances: acceptedQueueBalances,
      readiness_source: 'PERSISTED_READBACK', close_http_status: null, open_http_status: openResponse.status(),
      before: initial, after_ready: ready, after_acceptance: accepted,
      assertions: ['real outgoing and incoming supervisor login forms', 'UI-opened current shift session', 'TEST_ONLY 500 kg preparation with two unique 250 kg QRs/queues', 'UI closure with explicitly authorized synthetic 0 kg and no transition scrap logs', '500 kg input = 500 kg closing remnant + 0 kg consumption + 0 kg scrap', 'no production, scrap, duplicate consumption or queue mutation', 'persisted handoff retains the same queue IDs and balances', 'incoming supervisor receives both traceable QRs'],
    });
  } finally {
    await incomingContext.close();
  }
}

test('RUN-16 relevo de turno por UI con saldos persistidos', async ({ page, browser, request }, testInfo) => {
  if (process.env.TRACEFLOW_RUN16_RESUME !== '1') {
    test.skip(true, 'Use the dedicated guarded RUN-16 resume configuration.');
  }
  const release = require('./run06-visible-preparation-helpers.v1.cjs').acquireWriteLock();
  try { await executeRun16Handoff({ page, browser, request }, testInfo); }
  finally { release(); }
});

test('RUN-01 cadena industrial completa', async ({ request }, testInfo) => {
  await assertDisposableTarget(request);
  await requireExpectedState(testInfo, 'RUN-01', 'No complete TEST_ONLY fixture contract currently binds receipt, formula, extrusion run/rack, loom BOM, and confirmed destination for a single UI operation chain.', { status: 'BLOCKED' });
});

test('RUN-18 operaciones concurrentes con reconciliación temporal', async ({ browser, request }, testInfo) => {
  const targetIdentity = await assertDisposableTarget(request);
  const fixture = createRunFixtureIdentity('RUN-18', process.env.TRACEFLOW_RUN18_EXECUTION_KEY || randomUUID());

  const contexts = [await browser.newContext(), await browser.newContext()];
  const observerContext = await browser.newContext();
  const operationEvidence = [];
  try {
    const pages = await Promise.all(contexts.map((context) => context.newPage()));
    const observerPage = await observerContext.newPage();
    // Use one real login and share its verified token across two browser contexts.
    // Logging the same TEST_ONLY user into both contexts in parallel invalidates
    // the first token because the backend tracks one session token per user.
    const firstActor = await authenticateTestOnlyWarehouseAdmin(pages[0], testInfo, 'RUN-18', fixture);
    const sharedSession = await pages[0].evaluate(() => ({
      token: localStorage.getItem('auth_token'),
      userJson: localStorage.getItem('auth_user'),
    }));
    const actors = [firstActor, await attachVerifiedTestOnlyWarehouseAdminSession(
      pages[1], testInfo, 'RUN-18', fixture, firstActor, sharedSession,
    )];
    const users = actors.map((actor) => actor.user);
    if (users[0].id !== users[1].id || actors.some((actor) => actor.authorization.role !== 'ADMIN_ALM' || actor.authorization.area !== 'ALMACEN')) {
      await requireExpectedState(testInfo, 'RUN-18', 'Both contexts must authenticate the same protected TEST_ONLY ADMIN_ALM identity with the authorized area.', {
        status: 'BLOCKED', fixture_id: fixture.fixture_id, qr_batch_created: false,
      });
    }
    const observer = await authenticateTestOnlyWarehouseObserver(observerPage, testInfo, 'RUN-18', fixture, users[0].areaId);

    let preflight;
    try {
      preflight = await readRun18Preconditions(pages[0], observerPage, users[0].areaId, fixture);
    } catch {
      await requireExpectedState(testInfo, 'RUN-18', 'Read-only fixture binding failed before any receipt request was submitted.', { status: 'BLOCKED', fixture_id: fixture.fixture_id });
    }
    if (preflight.blocker) {
      await requireExpectedState(testInfo, 'RUN-18', preflight.blocker, { status: 'BLOCKED', fixture_id: fixture.fixture_id, diagnostics: preflight.diagnostics, qr_batch_created: false });
    }
    preflight.diagnostics.observer_authorization = observer.authorization;

    let qrPreparation;
    try {
      qrPreparation = await prepareTestOnlyQrLabels(pages[0], 'RUN-18', fixture, 2, actors[0].authorization, targetIdentity);
    } catch (error) {
      saveEvidence('RUN-18', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id,
        material_provenance: preflight.material_provenance,
        qr_fixture_preparation: 'PARTIAL',
        blocker: 'QR preparation was attempted through the authorized application route but did not complete with verifiable evidence.',
      });
      throw error;
    }
    if (qrPreparation.blocker) {
      await requireExpectedState(testInfo, 'RUN-18', qrPreparation.blocker, {
        status: 'BLOCKED', fixture_id: fixture.fixture_id, diagnostics: preflight.diagnostics, qr_batch_created: false,
      });
    }
    preflight.operations = preflight.operations.map((operation, index) => {
      const label = qrPreparation.labels[index];
      return { ...operation, qrCode: label.qrCode, scanPayload: label.scanPayload, qr_fingerprint: createHash('sha256').update(label.qrCode).digest('hex') };
    });

    let buttons;
    try {
      buttons = await Promise.all(preflight.operations.map((operation, index) => prepareWarehouseReceiptForm(
        pages[index], operation, preflight.material, preflight.location,
      )));
    } catch {
      saveEvidence('RUN-18', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id,
        qr_batch_id: Number(qrPreparation.batch.id), qr_batch_code: String(qrPreparation.batch.batch_code),
        qr_codes: qrPreparation.evidence.qr_codes,
        material_provenance: preflight.material_provenance,
        blocker: 'Both authorized receipt forms could not be prepared; the verified QR fixture batch exists, but neither receipt POST was attempted.',
      });
      throw new Error('RUN-18 receipt form preparation failed after QR fixture creation; no receipt POST was attempted.');
    }
    operationEvidence.push(...preflight.operations.map((operation) => ({
      operation_key: operation.operation_key,
      client_request_key: operation.operation_key,
      folio: operation.folio,
      quantity_kg: operation.quantity_kg,
      qr_fingerprint: operation.qr_fingerprint,
      qr_code: operation.qrCode,
      material_provenance: preflight.material_provenance,
      http_status: null,
    })));

    const barrier = createTwoRequestBarrier();
    const interceptors = contexts.map((context, index) => context.route('**/api/reception', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'POST' || url.origin !== apiOrigin || url.pathname !== '/api/reception') {
        await route.continue();
        return;
      }
      const operation = operationEvidence[index];
      let payload = null;
      try { payload = request.postDataJSON(); } catch { payload = null; }
      operation.request_payload_contract = receiptRequestContract(payload, operation);
      const released = await barrier.arrive();
      if (!released) {
        operation.http_status = 0;
        await route.abort('timedout').catch(() => {});
        return;
      }
      operation.started_monotonic_ms = performance.now();
      operation.request_started_at = new Date().toISOString();
      try {
        await route.continue();
      } catch {
        operation.completed_monotonic_ms = performance.now();
        operation.response_completed_at = new Date().toISOString();
        operation.network_error = true;
        await route.abort('connectionreset').catch(() => {});
      }
    }));
    await Promise.all(interceptors);

    const responseCaptures = preflight.operations.map((operation, index) => pages[index].waitForResponse((response) => {
      const request = response.request();
      const url = new URL(request.url());
      if (request.method() !== 'POST' || url.origin !== apiOrigin || url.pathname !== '/api/reception') return false;
      let payload = null;
      try { payload = request.postDataJSON(); } catch { payload = null; }
      return payload?.folio === operation.folio;
    }, { timeout: 15000 }).then(async (response) => {
      operationEvidence[index].http_status = response.status();
      const responseBody = await response.body().catch(() => Buffer.alloc(0));
      if (response.status() >= 400) {
        let parsedBody = null;
        try { parsedBody = JSON.parse(responseBody.toString('utf8')); } catch {}
        operationEvidence[index].response_contract = receiptValidationContract(parsedBody);
      }
      operationEvidence[index].completed_monotonic_ms = performance.now();
      operationEvidence[index].response_completed_at = new Date().toISOString();
    }).catch(() => {
      operationEvidence[index].response_capture_timeout = true;
    }));

    const clickResults = await Promise.allSettled(buttons.map((button) => button.click()));
    await Promise.all(responseCaptures);
    barrier.close();
    if (operationEvidence.every((operation) => !Number.isFinite(operation.started_monotonic_ms))) {
      saveEvidence('RUN-18', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id,
        qr_batch_id: Number(qrPreparation.batch.id), qr_batch_code: String(qrPreparation.batch.batch_code),
        qr_codes: qrPreparation.evidence.qr_codes,
        material_provenance: preflight.material_provenance,
        blocker: 'The two receipt POST requests did not reach the shared barrier; no receipt request was dispatched, but the authorized QR fixture batch and label reservations exist.',
        diagnostics: preflight.diagnostics,
      });
      throw new Error('RUN-18 mutation barrier was not reached after QR fixture creation; no receipt POST was sent.');
    }

    let afterA;
    let afterB;
    try {
      [afterA, afterB] = await Promise.all(preflight.operations.map((operation, index) => readReceiptSnapshot(
        observerPage, Number(preflight.material.id), operation.folio, operation.qrCode,
      )));
    } catch {
      saveEvidence('RUN-18', {
        status: 'PARTIAL', fixture_id: fixture.fixture_id,
        operation_intervals: operationEvidence.map(({ operation_key, client_request_key, folio, qr_fingerprint, http_status, started_monotonic_ms, completed_monotonic_ms, request_started_at, response_completed_at, network_error }) => ({ operation_key, client_request_key, folio, qr_fingerprint, http_status, started_monotonic_ms, completed_monotonic_ms, request_started_at, response_completed_at, network_error: Boolean(network_error) })),
        reconciliation: 'Read-only inventory/lot evidence was unavailable after one or more requests reached the backend.',
        material_provenance: preflight.material_provenance,
      });
      throw new Error('RUN-18 received a mutation request but could not complete read-only reconciliation; catalog status remains PARTIAL.');
    }

    const verification = validateRun18ConcurrencyEvidence({
      fixture,
      operations: operationEvidence,
      before: preflight.before,
      after: {
        warehouse_kg: afterA.warehouse_kg,
        lots: [
          ...afterA.matching_lots.map((lot) => ({ ...lot, folio: preflight.operations[0].folio })),
          ...afterB.matching_lots.map((lot) => ({ ...lot, folio: preflight.operations[1].folio })),
        ],
      },
    });
    const exactReconciliation = verification.valid
      && verification.overlap === true
      && sameReceiptInventorySnapshot(afterA, afterB);
    const intervalEvidence = operationEvidence.map(({ operation_key, client_request_key, folio, qr_fingerprint, http_status, started_monotonic_ms, completed_monotonic_ms, request_started_at, response_completed_at, request_payload_contract, response_contract }) => ({ operation_key, client_request_key, folio, qr_fingerprint, http_status, started_monotonic_ms, completed_monotonic_ms, request_started_at, response_completed_at, request_payload_contract, response_contract }));
    saveEvidence('RUN-18', {
      status: exactReconciliation ? 'PASS' : 'PARTIAL',
      result: exactReconciliation ? 'OVERLAPPING_POST_INTERVALS_AND_EXACT_ONCE_RECONCILIATION_CAPTURED' : 'PARTIAL_EVIDENCE_CAPTURED',
      fixture_id: fixture.fixture_id,
      request_interval_definition: 'Actual POST /api/reception dispatch-to-response intervals measured with a monotonic clock; backend transaction-internal timestamps are not exposed.',
      operation_intervals: intervalEvidence,
      overlap_proven_at_http_boundary: verification.overlap === true,
      verification_errors: verification.errors,
      before: preflight.before,
      after: { warehouse_kg: afterA.warehouse_kg, warehouse_kg_second_read: afterB.warehouse_kg },
      reconciliation: verification.reconciliation,
      independent_snapshot_match: sameReceiptInventorySnapshot(afterA, afterB),
      click_results: clickResults.map((result) => result.status),
      catalog_status_after_capture: exactReconciliation ? 'PASS' : 'PARTIAL_REQUIRES_REVIEW',
      diagnostics: preflight.diagnostics,
      material_provenance: preflight.material_provenance,
    });
    if (!exactReconciliation) {
      throw new Error('RUN-18 concurrent mutation intervals, successful HTTP responses, independent snapshots, or exact-once reconciliation did not verify; evidence remains PARTIAL.');
    }
    testInfo.annotations.push({ type: 'evidence', description: 'Captured two overlapping successful receipt intervals and identical independent exact-once snapshots; RUN-18 evidence is PASS.' });
  } finally {
    await Promise.all([...contexts, observerContext].map((context) => context.close()));
  }
});

test('RUN-19 pérdida de conexión y reintento idempotente', async ({ browser, page, request }, testInfo) => {
  const observerContext = await browser.newContext();
  try {
  const targetIdentity = await assertDisposableTarget(request);
  const run19Fixture = createRunFixtureIdentity('RUN-19', process.env.TRACEFLOW_RUN19_EXECUTION_KEY || randomUUID());
  const actor = await authenticateTestOnlyWarehouseAdmin(page, testInfo, 'RUN-19', run19Fixture);
  const user = actor.user;
  if (!user.areaId || user.areaCode !== 'ALMACEN') {
    await requireExpectedState(testInfo, 'RUN-19', 'The authenticated TEST_ONLY ADMIN_ALM does not resolve to a consistent Almacén area.', { status: 'BLOCKED', qr_batch_created: false });
  }
  const observerPage = await observerContext.newPage();
  const observer = await authenticateTestOnlyWarehouseObserver(observerPage, testInfo, 'RUN-19', run19Fixture, user.areaId);
  const folio = run19Fixture.fixture_id;
  let preconditions = await readRun19Preconditions(page, observerPage, user.areaId, folio);
  if (preconditions.blocker) await requireExpectedState(testInfo, 'RUN-19', preconditions.blocker, { status: 'BLOCKED', diagnostics: preconditions.diagnostics, observer_authorization: observer.authorization, qr_batch_created: false });
  preconditions.observer_authorization = observer.authorization;

  let qrPreparation;
  try {
    qrPreparation = await prepareTestOnlyQrLabels(page, 'RUN-19', run19Fixture, 1, actor.authorization, targetIdentity, preconditions);
  } catch (error) {
    saveEvidence('RUN-19', {
      status: 'PARTIAL', fixture_id: run19Fixture.fixture_id,
      material_provenance: preconditions.material_provenance,
      qr_fixture_preparation: 'PARTIAL',
      blocker: 'QR preparation was attempted through the authorized application route but did not complete with verifiable evidence.',
    });
    throw error;
  }
  if (qrPreparation.blocker) await requireExpectedState(testInfo, 'RUN-19', qrPreparation.blocker, {
    status: 'BLOCKED', fixture_id: run19Fixture.fixture_id, diagnostics: preconditions.diagnostics, qr_batch_created: false,
  });
  preconditions = { ...preconditions, ...qrPreparation.labels[0] };
  saveEvidence('RUN-19', {
    status: 'PARTIAL', fixture_id: run19Fixture.fixture_id,
    qr_fixture_preparation: 'PREPARED', qr_batch_created: true,
    material_provenance: preconditions.material_provenance,
    qr_batch_id: Number(qrPreparation.batch.id), qr_batch_code: String(qrPreparation.batch.batch_code),
    qr_label_preview_sha256: qrPreparation.labels[0].payload_sha256,
    blocker: 'A verified run-scoped QR and label preview are prepared; the receipt mutation outcome is not yet evidenced.',
  });

  const { material, location, qrCode, scanPayload } = preconditions;
  const materialId = Number(material.id);
  const locationLabel = [location.code, location.name].filter(Boolean).join(' - ');
  const materialCode = String(material.internal_code || material.material_code?.code || material.code);
  const materialLabel = (material.category?.code ? material.category.code + ' ' : '') + materialCode + ' - ' + material.name;
  const before = await readReceiptSnapshot(observerPage, materialId, folio);
  if (before.matching_lots.length !== 0) throw new Error('Generated RUN-19 folio unexpectedly already exists.');

  let receptionAttempts = 0;
  let firstBackendStatus = null;
  await page.route('**/api/reception', async (route) => {
    if (route.request().method() !== 'POST' || new URL(route.request().url()).origin !== apiOrigin) {
      await route.continue();
      return;
    }
    receptionAttempts += 1;
    const response = await route.fetch();
    if (receptionAttempts === 1) {
      firstBackendStatus = response.status();
      if (!response.ok()) {
        await route.fulfill({ response });
        return;
      }
      // The real request reaches and commits in QA; only its response is dropped.
      await route.abort('connectionreset');
      return;
    }
    await route.fulfill({ response });
  });

  await page.goto(new URL('/warehouse/receive?qr=' + encodeURIComponent(scanPayload), frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
  await page.getByText('Buscar por código o nombre...', { exact: true }).click();
  await page.getByPlaceholder('Buscar por código, nombre o descripción...').first().fill(materialCode);
  await page.getByText(materialLabel, { exact: true }).click();
  const folioInput = page.getByPlaceholder('Ej. FAC-2023-001');
  await expect(folioInput).toBeVisible({ timeout: 15000 });
  await page.getByText('Seleccionar localidad...', { exact: true }).click();
  await page.getByText(locationLabel, { exact: true }).click();
  await page.getByPlaceholder('Ej. FAC-2023-001').fill(folio);
  await page.getByPlaceholder('Ej. 1000').fill('1');
  await page.getByPlaceholder('Ej. 25').fill('1');
  await page.getByPlaceholder('Ej. 12.50').fill('0');
  const saveButton = page.getByRole('button', { name: 'Guardar Material', exact: true });
  await expect(saveButton).toBeEnabled();
  await saveButton.click();
  await expect(page.getByRole('alert')).toContainText('No se recibió confirmación del servidor.');
  if (firstBackendStatus !== 200) {
    throw new Error('The injected response loss did not follow a successful real backend receipt.');
  }

  const afterLostResponse = await readReceiptSnapshot(observerPage, materialId, folio, qrCode);
  if (afterLostResponse.matching_lots.length !== 1
    || afterLostResponse.matching_lots[0].available_amount !== 1
    || afterLostResponse.matching_lots[0].reception_events !== 1
    || afterLostResponse.warehouse_kg !== Number((before.warehouse_kg + 1).toFixed(6))) {
    saveEvidence('RUN-19', { status: 'PARTIAL', fixture_id: run19Fixture.fixture_id, material_provenance: preconditions.material_provenance, backend_status: firstBackendStatus, before, after_lost_response: afterLostResponse });
    throw new Error('The committed receipt is not persisted exactly once after the network response loss.');
  }

  // Honor the shared button anti-double-click window before simulating an operator retry.
  await page.waitForTimeout(550);
  const retryResponsePromise = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).origin === apiOrigin
    && new URL(response.url()).pathname === '/api/reception');
  await saveButton.click();
  const retryResponse = await retryResponsePromise;
  if (retryResponse.status() !== 409) {
    saveEvidence('RUN-19', { status: 'PARTIAL', fixture_id: run19Fixture.fixture_id, material_provenance: preconditions.material_provenance, backend_status: firstBackendStatus, retry_http_status: retryResponse.status(), before, after_lost_response: afterLostResponse });
    throw new Error('Retrying the same activated QR must be rejected with HTTP 409 without a second receipt.');
  }
  await expect(page.getByRole('alert')).toBeVisible();
  const afterRetry = await readReceiptSnapshot(observerPage, materialId, folio, qrCode);
  if (!sameSnapshot(afterLostResponse, afterRetry) || receptionAttempts !== 2) {
    saveEvidence('RUN-19', { status: 'PARTIAL', fixture_id: run19Fixture.fixture_id, material_provenance: preconditions.material_provenance, backend_status: firstBackendStatus, retry_http_status: retryResponse.status(), attempts: receptionAttempts, before, after_lost_response: afterLostResponse, after_retry: afterRetry });
    throw new Error('Receipt retry changed persisted stock, lot, or genealogy state.');
  }

  saveEvidence('RUN-19', {
    status: 'PASS',
    fixture_id: run19Fixture.fixture_id,
    mutation: 'real reception submitted through authenticated UI; backend commit succeeded before the first response was dropped',
    first_http_status: firstBackendStatus,
    retry_http_status: retryResponse.status(),
    attempts: receptionAttempts,
    material_id: materialId,
    location_id: Number(location.id),
    inventory_kg_before: before.warehouse_kg,
    inventory_kg_after: afterLostResponse.warehouse_kg,
    persisted_run_lots_after_retry: afterRetry.matching_lots.length,
    persisted_reception_events_after_retry: afterRetry.matching_lots[0].reception_events,
    material_provenance: preconditions.material_provenance,
    observer_authorization: preconditions.observer_authorization,
    qr_batch_created: true,
    qr_batch_id: Number(qrPreparation.batch.id),
    qr_batch_code: String(qrPreparation.batch.batch_code),
    qr_label_preview_sha256: qrPreparation.labels[0].payload_sha256,
    assertions: ['real form authentication with protected TEST_ONLY ADMIN_ALM', 'exact QA industrial health target', 'live ADMIN_ALM/ALMACEN qr.generate or qr.create permission', 'run-scoped TEST_ONLY QR batch and encrypted thermal label prepared through existing routes', 'report-bound active TEST_ONLY KG material and active location', 'real commit with dropped response', 'retry rejected with HTTP 409', 'stock and lot unchanged after retry', 'single reception genealogy event'],
  });
  } finally {
    await observerContext.close();
  }
});


