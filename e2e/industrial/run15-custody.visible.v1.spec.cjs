'use strict';

// Requires an independently captured, protected RUN-15 Telares source proof.
// No source fixture is synthesized here. A missing proof blocks all UI writes.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const { parseProfileAccounts, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const contract = require('./run15-custody-contract.v1.cjs');

const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const store = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial');
const enabled = process.env.TRACEFLOW_RUN15_EXECUTE === '1' && process.env.TRACEFLOW_RUN15_REVIEWED === '1' &&
  process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-15';

function protectedFile(name) {
  if (path.win32.normalize(process.env.LOCALAPPDATA || '').toLowerCase() !== 'c:\\users\\maicr\\appdata\\local') {
    throw new Error('RUN-15 requires the protected local TraceFlow store.');
  }
  const root = fs.realpathSync(store);
  const file = path.join(store, name);
  const stat = fs.lstatSync(file);
  const real = fs.realpathSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(real).toLowerCase() !== root.toLowerCase()) {
    throw new Error('RUN-15 protected file path is invalid.');
  }
  return fs.readFileSync(real, 'utf8').replace(/^\uFEFF/, '');
}

function accountFor(destination) {
  const matches = parseProfileAccounts(protectedFile('industrial-accounts.env')).filter((a) =>
    roleCode(a.role) === `SUPERVISOR_${destination}` && areaCode(a.area) === destination && /^qa_/i.test(a.username || '') && a.password);
  if (matches.length !== 1) throw new Error(`RUN-15 requires exactly one protected ${destination} supervisor.`);
  return matches[0];
}

async function login(page, account, destination) {
  await page.goto(`${UI}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(account.password);
  const pending = page.waitForResponse((r) => new URL(r.url()).origin === API && new URL(r.url()).pathname === '/api/auth/login' && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await pending;
  const body = await response.json().catch(() => null);
  const user = body?.data?.user || body?.user;
  if (response.status() !== 200 || roleCode(user?.role?.code || user?.role) !== `SUPERVISOR_${destination}` ||
      areaCode(user?.area?.code || user?.role?.area?.code) !== destination || !Number(user?.id)) {
    throw new Error(`RUN-15 ${destination} login identity was not verified.`);
  }
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  return Number(user.id);
}

async function get(page, route) {
  const url = new URL(route, API);
  if (url.origin !== API || !url.pathname.startsWith('/api/') || new URL(page.url()).origin !== UI) throw new Error('RUN-15 read scope invalid.');
  const result = await page.evaluate(async (u) => {
    const { default: client } = await import('/src/api/axiosClient.js');
    try { const r = await client.get(u); return { status: r.status, body: r.data }; }
    catch (e) { return { status: e?.response?.status || 0 }; }
  }, url.toString());
  if (result.status !== 200 || result.body?.success === false) throw new Error(`RUN-15 GET ${url.pathname} failed (${result.status}).`);
  return result.body?.message && typeof result.body.message === 'object' ? result.body.message : result.body?.data;
}

async function guardedClick(page, route, validate, action, journal) {
  let count = 0;
  let invalid = false;
  const gate = async (intercept) => {
    const request = intercept.request();
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return intercept.continue();
    const url = new URL(request.url());
    try {
      if (url.origin !== API || url.pathname !== route || request.method() !== 'POST' || ++count !== 1) throw new Error('scope');
      validate(request.postDataJSON());
      return intercept.continue();
    } catch { invalid = true; return intercept.abort(); }
  };
  await page.route('**/api/**', gate);
  try {
    journal({ event: 'UI_DISPATCH_ARMED', route });
    const pending = page.waitForResponse((r) => new URL(r.url()).origin === API && new URL(r.url()).pathname === route && r.request().method() === 'POST', { timeout: 30000 });
    await action();
    const response = await pending.catch(() => null);
    if (invalid || count !== 1 || !response?.ok()) throw new Error('RUN-15 UI outcome unconfirmed; do not retry.');
    const body = await response.json();
    if (body?.success !== true) throw new Error('RUN-15 UI response unconfirmed; do not retry.');
    journal({ event: 'UI_RESPONSE', route, status: response.status() });
    return body.data;
  } finally { await page.unroute('**/api/**', gate); }
}

test('RUN-15 custodia desde rollo TEST_ONLY verificado', async ({ browser, request }) => {
  test.skip(!enabled, 'Requiere revisión, turno exclusivo y prueba de origen RUN-15 protegida.');
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const health = await request.get(`${API}/api/health/test-target`);
  assertIndustrialTargetResponse(health.status(), await health.json(), expectedInstanceId);
  const binding = JSON.parse(protectedFile('run15-custody-binding.v1.json'));
  const sourceEvidence = JSON.parse(protectedFile('run15-custody-source.v1.json'));
  contract.verifySource({ binding, sourceEvidence, expectedInstanceId });
  const corteAccount = accountFor('CORTE');
  const processAccount = accountFor(binding.destination);
  const lockPath = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
  const lock = fs.openSync(lockPath, 'wx', 0o600);
  const journalPath = path.join(store, `run15-custody-${binding.executionKey}.jsonl`);
  let journalFd;
  let corteContext;
  let processContext;
  try {
    journalFd = fs.openSync(journalPath, 'wx', 0o600);
    const journal = (event) => { fs.writeSync(journalFd, `${JSON.stringify(event)}\n`); fs.fsyncSync(journalFd); };
    journal({ event: 'RUN_STARTED', namespace: binding.namespace, instanceId: expectedInstanceId });
    corteContext = await browser.newContext({ serviceWorkers: 'block' });
    processContext = await browser.newContext({ serviceWorkers: 'block' });
    const corte = await corteContext.newPage();
    const process = await processContext.newPage();
    const ids = [await login(corte, corteAccount, 'CORTE'), await login(process, processAccount, binding.destination)];
    if (ids[0] === ids[1]) throw new Error('RUN-15 requires distinct authorized actors.');
    const route = `/api/traceability/scan/${encodeURIComponent(binding.qrCode)}`;
    const options = await get(corte, `/api/corte/process-demand-options?destination_area_code=${binding.destination}`);
    const orders = await get(corte, `/api/corte/process-orders?destination_area_code=${binding.destination}`);
    const scan = await get(process, route);
    contract.verifyEligibility(binding, { options, orders, scan });
    await corte.goto(`${UI}/corte/laminado-orders`, { waitUntil: 'domcontentloaded' });
    await corte.getByLabel('Proceso destino').selectOption(binding.destination);
    await corte.getByLabel('PTI requerido').selectOption(String(binding.specificationId));
    await corte.getByPlaceholder('N rollos').fill('1');
    const created = await guardedClick(corte, '/api/corte/process-orders', (p) => contract.verifyOrderPayload(binding, p),
      () => corte.getByRole('button', { name: /Crear solicitud/ }).click(), journal);
    if (!Number(created?.id) || created.destination_area_code !== binding.destination || Number(created.specification?.id) !== Number(binding.specificationId)) {
      throw new Error('RUN-15 created order identity mismatch; do not retry.');
    }
    const current = await get(corte, `/api/corte/process-orders?destination_area_code=${binding.destination}`);
    const matching = current.filter((o) => ['REQUESTED', 'PARTIALLY_PICKED'].includes(o.status));
    if (matching.length !== 1 || Number(matching[0].id) !== Number(created.id)) throw new Error('RUN-15 FIFO order changed; do not retry.');
    journal({ event: 'ORDER_VERIFIED', orderId: Number(created.id), orderNumber: created.order_number });
    await process.goto(`${UI}/${binding.destination === 'LAMINADO' ? 'laminado' : 'globo'}/wip`, { waitUntil: 'domcontentloaded' });
    if (binding.destination === 'LAMINADO') await process.getByRole('tab', { name: /Órdenes de Corte/ }).click();
    const panel = process.getByRole('region', { name: `Recogida FIFO para ${binding.destination}` });
    await panel.getByPlaceholder('Escanea el QR viajero en Telares').fill(binding.qrCode);
    await guardedClick(process, '/api/corte/process-pickup-scan', (p) => contract.verifyPickupPayload(binding, p),
      () => panel.getByRole('button', { name: 'Confirmar recogida' }).click(), journal);
    const finalOrders = await get(corte, `/api/corte/process-orders?destination_area_code=${binding.destination}&include_closed=true`);
    const finalScan = await get(process, route);
    contract.verifyCustodyReadback(binding, created.id, finalOrders, finalScan);
    journal({ event: 'CUSTODY_READBACK_VERIFIED', orderId: Number(created.id), rollId: Number(binding.rollId) });
  } finally {
    await corteContext?.close(); await processContext?.close();
    if (journalFd !== undefined) fs.closeSync(journalFd);
    fs.closeSync(lock); fs.unlinkSync(lockPath);
  }
});
