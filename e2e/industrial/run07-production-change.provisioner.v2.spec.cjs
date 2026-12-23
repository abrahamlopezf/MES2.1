'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { areaCode, parseProfileAccounts, roleCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const extension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const run07 = require('./run07-production-change.visible.v2.cjs');
const provisioner = require('./run07-production-change.provisioner.v2.cjs');

const localDataDir = process.env.LOCALAPPDATA || '';
const storeDirectory = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
const workspaceRoot = path.resolve(__dirname, '../..');
const accountFile = path.join(storeDirectory, 'industrial-accounts.env');
const bindingFile = path.join(storeDirectory, 'run07-production-change-binding.v2.json');

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function protectedRead(file, label) {
  try {
    const root = fs.realpathSync(storeDirectory);
    const stat = fs.lstatSync(file);
    const real = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !isInside(root, real) || isInside(fs.realpathSync(workspaceRoot), real)) {
      throw new Error('invalid protected source');
    }
    return fs.readFileSync(real, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    throw new Error(`${label} is unavailable or outside the protected local QA store.`);
  }
}

function loadSupervisor() {
  const accounts = parseProfileAccounts(protectedRead(accountFile, 'Protected TEST_ONLY Extrusion accounts'));
  const matches = accounts.filter((account) => roleCode(account.role) === 'SUPERVISOR_EXTRUSION' &&
    areaCode(account.area) === 'EXTRUSION' && /^qa_release_/i.test(account.username || '') && account.password);
  if (matches.length !== 1) throw new Error('RUN-07 provisioning requires exactly one protected TEST_ONLY Extrusion supervisor; no UI action was attempted.');
  return matches[0];
}

async function readApi(page, pathname) {
  const url = new URL(pathname, provisioner.API_ORIGIN);
  if (url.origin !== provisioner.API_ORIGIN || !url.pathname.startsWith('/api/')) throw new Error('RUN-07 provisioning GET escaped the authorized loopback API.');
  const result = await page.evaluate(async (targetUrl) => {
    const token = localStorage.getItem('auth_token');
    if (!token) return { status: 401, body: null };
    const response = await fetch(targetUrl, { cache: 'no-store', headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, url.toString());
  return { status: result.status, body: result.body, success: result.body?.success !== false };
}

async function loginVisible(page, account) {
  await page.goto(`${provisioner.UI_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByRole('textbox', { name: 'Contraseña' }).fill(account.password);
  const pending = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).origin === provisioner.API_ORIGIN && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await pending;
  if (response.status() !== 200) throw new Error(`Protected RUN-07 supervisor login returned HTTP ${response.status()}.`);
  const body = await response.json().catch(() => null);
  const user = body?.data?.user || body?.user;
  const role = String(user?.role?.code || user?.role?.name || user?.role || '').toUpperCase();
  const area = String(user?.area?.code || user?.role?.area?.code || '').toUpperCase();
  if (!user || role !== 'SUPERVISOR_EXTRUSION' || area !== 'EXTRUSION') {
    throw new Error('RUN-07 visible provisioning login is not the protected Extrusion supervisor.');
  }
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
}

test('RUN-07 visible provisioner verifies target and UI readbacks before sealing a binding', async ({ page }, testInfo) => {
  test.skip(process.env.TRACEFLOW_RUN07_PROVISION_VISIBLE !== '1',
    'Visible RUN-07 provisioner is opt-in; this test was not executed.');
  test.setTimeout(180000);
  provisioner.assertAuthorizedLocalAppData(localDataDir);
  const expectedInstanceId = readIndustrialExpectedInstanceId(localDataDir);
  const chain = extension.readAndVerifyExtensionChain({ localDataDir, expectedInstanceId });
  if (chain?.chainVersion !== 2 || chain?.version !== 2) throw new Error('RUN-07 v2 extension chain is not sealed; no UI operation was attempted.');

  // Shared setup verifies the live v3 fingerprint and all 60 guards read-only.
  await industrialGlobalSetup();
  // The authenticated target readback needs the frontend origin that owns the
  // protected supervisor session token.
  await page.goto(`${provisioner.UI_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  await loginVisible(page, loadSupervisor());
  const targetResponse = await readApi(page, provisioner.READ_PATHS.target);
  const target = assertIndustrialTargetResponse(targetResponse.status, targetResponse.body, expectedInstanceId);

  // Diagnose every prerequisite through authenticated GETs before any possible UI action.
  const [machines, queues, session, formulas, wip, qrBatches] = await Promise.all([
    readApi(page, provisioner.READ_PATHS.machines),
    readApi(page, provisioner.READ_PATHS.queues),
    readApi(page, provisioner.READ_PATHS.session),
    readApi(page, provisioner.READ_PATHS.formulas),
    readApi(page, provisioner.READ_PATHS.wip),
    readApi(page, provisioner.READ_PATHS.qrBatches),
  ]);
  const readiness = provisioner.assertReadOnlyApiPreflight({ machines, queues, session, formulas, wip, qrBatches });
  if (!readiness.ready) throw new Error('RUN-07 visible UI/API prerequisites are not ready.');

  const sessionData = provisioner.responseData(session.body);
  const groups = provisioner.responseData(queues.body);
  const batchReadbacks = provisioner.responseData(qrBatches.body);
  const preliminary = provisioner.findRun07QueuePair({ groups, chain, sessionId: sessionData?.id, qrBatches: batchReadbacks });
  const [sourceMassBalance, targetMassBalance] = await Promise.all([
    readApi(page, `/api/extrusion/mass-balance/${encodeURIComponent(preliminary.source.consumption_order_qr_id)}`),
    readApi(page, `/api/extrusion/mass-balance/${encodeURIComponent(preliminary.target.consumption_order_qr_id)}`),
  ]);
  for (const [label, response] of [['source balance', sourceMassBalance], ['target balance', targetMassBalance]]) {
    if (response.status !== 200 || response.body?.success === false) {
      throw new Error(`RUN-07 ${label} readback failed with HTTP ${response.status}; binding was not written.`);
    }
  }

  // Confirm the same queue pair is visible on the existing operator board.
  await page.goto(`${provisioner.UI_ORIGIN}/extrusion/board`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(preliminary.source.consumption_order_qr_id, { exact: false })).toBeVisible();
  await expect(page.getByText(preliminary.target.consumption_order_qr_id, { exact: false })).toBeVisible();

  const verified = provisioner.assertProvisionedReadbacks({
    target, chain, session: sessionData, queueGroups: groups,
    qrBatches: batchReadbacks,
    sourceMassBalance: provisioner.responseData(sourceMassBalance.body),
    targetMassBalance: provisioner.responseData(targetMassBalance.body), expectedInstanceId,
  });
  const binding = provisioner.buildBinding({ verified, chain });
  const destination = provisioner.assertBindingDestination({ storeDirectory, candidateFile: bindingFile, workspaceRoot });
  const fileSha256 = provisioner.writeBindingOnce(destination, binding);
  await testInfo.attach('run07-provisioning-binding-readback.json', {
    body: Buffer.from(JSON.stringify({ status: 'BINDING_SEALED_AFTER_READBACKS', target,
      extensionFileSha256: chain.fileSha256, bindingFileSha256: fileSha256,
      sessionId: sessionData.id, activeQueueId: verified.pair.source.id, waitingQueueId: verified.pair.target.id,
      sourceMassBalance: provisioner.responseData(sourceMassBalance.body),
      targetMassBalance: provisioner.responseData(targetMassBalance.body) }, null, 2)),
    contentType: 'application/json',
  });
  run07.assertBinding(binding, expectedInstanceId, chain);
});
