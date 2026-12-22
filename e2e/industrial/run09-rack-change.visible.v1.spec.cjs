'use strict';
// Opt-in only. The independent TEST_ONLY mix and virgin QR batch must have
// already been provisioned through approved UI and bound in protected evidence.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { test, expect } = require('@playwright/test');
const { parseProfileAccounts, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { assertIsolatedRackAllocation } = require('./industrial-rack-allocation-guard.v1.cjs');
const c = require('./run09-rack-change-contract.v1.cjs');
const API = 'http://127.0.0.1:4001';
const UI = 'http://127.0.0.1:5174';
const store = path.join(process.env.LOCALAPPDATA || '', 'TraceFlow', 'qa-industrial');
const enabled = process.env.TRACEFLOW_RUN09_EXECUTE === '1' && process.env.TRACEFLOW_RUN09_REVIEWED === '1' &&
  process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === 'RUN-09';

function readProtected(name) {
  if (path.win32.normalize(process.env.LOCALAPPDATA || '').toLowerCase() !== 'c:\\users\\maicr\\appdata\\local') throw new Error('Protected store required.');
  const root = fs.realpathSync(store), file = path.join(store, name), stat = fs.lstatSync(file), real = fs.realpathSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(real).toLowerCase() !== root.toLowerCase()) throw new Error('Protected file invalid.');
  return fs.readFileSync(real, 'utf8').replace(/^\uFEFF/, '');
}
async function get(page, route) {
  const url = new URL(route, API);
  if (url.origin !== API || !url.pathname.startsWith('/api/') || new URL(page.url()).origin !== UI) throw new Error('Read scope invalid.');
  const result = await page.evaluate(async (u) => {
    const { default: client } = await import('/src/api/axiosClient.js');
    try { const r = await client.get(u); return { status: r.status, body: r.data }; }
    catch (e) { return { status: e?.response?.status || 0 }; }
  }, url.toString());
  if (result.status !== 200 || result.body?.success === false) throw new Error(`GET ${url.pathname} failed (${result.status}).`);
  return result.body?.message && typeof result.body.message === 'object' ? result.body.message : result.body?.data;
}
async function clickPost(page, route, validate, action, journal) {
  let count = 0, invalid = false;
  const gate = async (intercept) => {
    const r = intercept.request();
    if (['GET', 'HEAD', 'OPTIONS'].includes(r.method())) return intercept.continue();
    const url = new URL(r.url());
    try {
      if (url.origin !== API || url.pathname !== route || r.method() !== 'POST' || ++count !== 1) throw new Error('scope');
      validate(r.postDataJSON()); return intercept.continue();
    } catch { invalid = true; return intercept.abort(); }
  };
  await page.route('**/api/**', gate);
  try {
    journal({ event: 'UI_DISPATCH_ARMED', route });
    const pending = page.waitForResponse((r) => new URL(r.url()).origin === API && new URL(r.url()).pathname === route && r.request().method() === 'POST', { timeout: 30000 });
    await action();
    const response = await pending.catch(() => null);
    if (invalid || count !== 1 || !response?.ok()) throw new Error('RUN-09 UI outcome unconfirmed; do not retry.');
    const body = await response.json();
    if (body?.success !== true) throw new Error('RUN-09 response unconfirmed; do not retry.');
    journal({ event: 'UI_RESPONSE', route, status: response.status() });
    return body.data || body;
  } finally { await page.unroute('**/api/**', gate); }
}
async function createRack(page, code, journal) {
  await page.getByRole('button', { name: 'Crear rack con QR', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Registrar rack PTI' });
  await dialog.getByRole('button', { name: 'Escanear QR virgen para el rack' }).click();
  await page.getByRole('button', { name: 'Escribir código', exact: true }).last().click();
  await page.getByPlaceholder('Escribe o pistolea el código QR...').last().fill(code);
  await page.getByRole('button', { name: 'Ingresar', exact: true }).last().click();
  await expect(dialog.getByText(code, { exact: true })).toBeVisible();
  await dialog.locator('#new-rack-capacity').fill('100');
  await clickPost(page, '/api/extrusion/racks', (p) => {
    if (p?.virgin_qr_code !== code || Number(p?.max_capacity) !== 100) throw new Error('Rack payload invalid.');
  }, () => dialog.getByRole('button', { name: 'Vincular QR y registrar Rack', exact: true }).click(), journal);
  const rows = await get(page, '/api/extrusion/racks');
  const matches = rows.filter((r) => r.qr_code === code && Number(r.current_quantity) === 0 && Number(r.max_capacity) === 100);
  if (matches.length !== 1) throw new Error('RUN-09 rack readback invalid.');
  journal({ event: 'RACK_CREATED_VERIFIED', rackId: Number(matches[0].id), qrCode: code });
  return matches[0];
}

test('RUN-09 cambio de rack con asignación y custodia reconciliadas', async ({ browser, request }) => {
  test.skip(!enabled, 'Requiere prueba de origen RUN-09 protegida, revisión y turno exclusivo.');
  const instance = readIndustrialExpectedInstanceId();
  const health = await request.get(`${API}/api/health/test-target`);
  assertIndustrialTargetResponse(health.status(), await health.json(), instance);
  const binding = JSON.parse(readProtected('run09-rack-binding.v1.json'));
  const evidence = JSON.parse(readProtected('run09-rack-source.v1.json'));
  c.verifySource({ binding, evidence, expectedInstanceId: instance });
  const accounts = parseProfileAccounts(readProtected('industrial-accounts.env')).filter((a) =>
    roleCode(a.role) === 'SUPERVISOR_EXTRUSION' && areaCode(a.area) === 'EXTRUSION' && /^qa_release_/i.test(a.username || '') && a.password);
  if (accounts.length !== 1) throw new Error('RUN-09 requires exactly one protected Extrusion supervisor.');
  const lockPath = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
  const lock = fs.openSync(lockPath, 'wx', 0o600);
  let fd, context;
  try {
    fd = fs.openSync(path.join(store, `run09-rack-${binding.executionKey}.jsonl`), 'wx', 0o600);
    const journal = (event) => { fs.writeSync(fd, `${JSON.stringify(event)}\n`); fs.fsyncSync(fd); };
    journal({ event: 'RUN_STARTED', namespace: binding.namespace, instanceId: instance });
    context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.goto(`${UI}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Usuario o No. de Nómina').fill(accounts[0].username);
    await page.getByPlaceholder('Contraseña', { exact: true }).fill(accounts[0].password);
    const login = page.waitForResponse((r) => new URL(r.url()).origin === API && new URL(r.url()).pathname === '/api/auth/login' && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
    const loginResponse = await login;
    const user = (await loginResponse.json())?.data?.user;
    if (loginResponse.status() !== 200 || roleCode(user?.role?.code || user?.role) !== 'SUPERVISOR_EXTRUSION' ||
      areaCode(user?.area?.code || user?.role?.area?.code) !== 'EXTRUSION') throw new Error('RUN-09 actor identity invalid.');
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
    const [queues, ptis, batches, balance, tokenPages] = await Promise.all([
      get(page, '/api/extrusion/queue'), get(page, '/api/extrusion/pti-products?is_active=true'),
      get(page, '/api/qr/batches?limit=500'), get(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.mixtureQr)}`),
      Promise.all(binding.tokens.map((t) => get(page, `/api/qr/codes?search=${encodeURIComponent(t.code)}&limit=500`))),
    ]);
    const batch = batches.find((b) => Number(b.id) === Number(binding.batchId));
    const tokens = tokenPages.flatMap((p) => p.items || []);
    c.verifyLive(binding, { queues, ptis, batch, tokens, balance });
    const racksBefore = await get(page, '/api/extrusion/racks');
    if (racksBefore.some((r) => binding.tokens.some((t) => t.code === r.qr_code))) throw new Error('RUN-09 QR already bound.');
    await page.goto(`${UI}/extrusion/rack-ingress`, { waitUntil: 'domcontentloaded' });
    const queueButton = page.getByRole('button').filter({ hasText: binding.mixtureQr });
    if (await queueButton.count()) await queueButton.first().click();
    await expect(page.getByText(binding.ptiCode, { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Por Bobinas / Piezas' }).click();
    await page.locator('.extrusion-ingress-step--count input[placeholder="0"]').fill('200');
    const racks = [];
    for (const token of binding.tokens) racks.push(await createRack(page, token.code, journal));
    assertIsolatedRackAllocation({ racks: await get(page, '/api/extrusion/racks'), fixtureRackIds: racks.map((r) => r.id),
      ptiProductId: binding.ptiProductId, shiftSessionId: binding.shiftSessionId });
    await page.getByRole('button', { name: 'Opciones Adicionales de Turno (Merma / Scrap y Observaciones)' }).click();
    await page.getByLabel('Merma / Scrap Operativo Estimado (Kg)').fill('10');
    await page.getByLabel('Motivo de Merma').selectOption('DESPERDICIO_OPERATIVO');
    await page.getByPlaceholder('Ej. natural, azul, negro').fill(binding.color);
    await page.getByPlaceholder('Observaciones de empaque, lote o turno...').fill(`[TEST_ONLY ${binding.namespace}] Synthetic rack change; no physical weighing asserted.`);
    const [freshQueues, freshBalance] = await Promise.all([get(page, '/api/extrusion/queue'),
      get(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.mixtureQr)}`)]);
    c.verifyLive(binding, { queues: freshQueues, ptis, batch, tokens, balance: freshBalance });
    assertIsolatedRackAllocation({ racks: await get(page, '/api/extrusion/racks'), fixtureRackIds: racks.map((r) => r.id),
      ptiProductId: binding.ptiProductId, shiftSessionId: binding.shiftSessionId });
    const result = await clickPost(page, '/api/extrusion/rack/scan', (p) => c.verifyScanPayload(binding, p),
      () => page.getByRole('button', { name: 'Confirmar ingreso a rack', exact: true }).click(), journal);
    const [afterBalance, afterRacks, scans] = await Promise.all([
      get(page, `/api/extrusion/mass-balance/${encodeURIComponent(binding.mixtureQr)}`), get(page, '/api/extrusion/racks'),
      Promise.all(binding.tokens.map((t) => get(page, `/api/traceability/scan/${encodeURIComponent(t.code)}`))),
    ]);
    c.verifyResult(binding, { balance: afterBalance, racks: afterRacks, scans, entries: result.production_entries });
    journal({ event: 'RACK_CHANGE_READBACK_VERIFIED', queueId: Number(binding.queueId), rackIds: racks.map((r) => Number(r.id)) });
  } finally {
    await context?.close();
    if (fd !== undefined) fs.closeSync(fd);
    fs.closeSync(lock); fs.unlinkSync(lockPath);
  }
});
