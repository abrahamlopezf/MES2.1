'use strict';
const path = require('node:path');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const { check, norm } = require('./run01-drain.v5.cjs');
const { readIndustrialExpectedInstanceId, assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { readRun01Catalog } = require('./run01-catalog-binding.cjs');
const LOCAL = process.env.LOCALAPPDATA || '', STORE = path.resolve(LOCAL, 'TraceFlow', 'qa-industrial');
const API = 'http://127.0.0.1:4001', UI = 'http://127.0.0.1:5174';
function chainContext() {
  h.assertProtectedStore();
  const instanceId = readIndustrialExpectedInstanceId(LOCAL), chain = readRun01Catalog({ localDataDir: LOCAL, expectedInstanceId: instanceId });
  return { instanceId, chain, s: chain.document.scenario };
}
function readJournal(name, s, chain, event) {
  const entries = h.protectedRead(path.join(STORE, name + '.v5.' + s.executionKey + '.journal.jsonl'), STORE, name)
    .trim().split(/\r?\n/).map(JSON.parse);
  check(entries[0].chainSha256 === chain.fileSha256 && entries.at(-1).event === event &&
    entries.at(-1).guards === 60, 'verified ' + name + ' journal required');
  return entries.at(-1);
}
async function loginSupervisor(page, instanceId) {
  const health = await page.request.get(API + '/api/health/test-target');
  assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
  await h.loginVisible(page, h.loadActor('SUPERVISOR_TELARES', 'TELARES'), 'SUPERVISOR_TELARES', 'TELARES');
  return h.assertAuthMe(await h.apiGet(page, '/api/auth/me'), 'SUPERVISOR_TELARES', 'TELARES', ['qr.read']);
}
async function loginGlobal(page, instanceId) {
  const health = await page.request.get(API + '/api/health/test-target');
  assertIndustrialTargetResponse(health.status(), await health.json(), instanceId);
  const actor = h.loadMixApprover();
  await page.goto(UI + '/login', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Usuario o No. de Nómina').fill(actor.username);
  await page.getByPlaceholder('Contraseña', { exact: true }).fill(actor.password);
  const response = page.waitForResponse(r => new URL(r.url()).origin === API &&
    new URL(r.url()).pathname === '/api/auth/login' && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  check((await response).status() === 200, 'global TEST_ONLY login failed');
  await page.waitForFunction(() => Boolean(localStorage.getItem('auth_token')));
  const me = await h.apiGet(page, '/api/auth/me');
  check(Number(me?.id) === Number(actor.userId) && norm(me?.role?.code || me?.role) === 'ADMIN_GENERAL',
    'sealed global TEST_ONLY identity required');
  return me;
}
function assertNotificationRecipients(users, allowed) {
  check(Array.isArray(users), 'complete user listing required');
  const recipients = users.filter(u => u.is_active && ['SUPERVISOR_LAMINADO', 'ADMIN_LAMINADO'].includes(norm(u.role?.code)));
  check(recipients.every(u => allowed[norm(u.role?.code)] && u.username === allowed[norm(u.role?.code)]),
    'roll would notify a non-fixture account');
  return recipients.length;
}
function assertEmptyLoom(loom, s) {
  check(Number(loom?.id) === Number(s.loomId) && loom.code === s.loomCode && loom.is_active &&
    Number(loom.current_spools_count || 0) === 0 && Number(loom.current_wip_kg || 0) === 0 &&
    !(loom.runs || []).length && Number(loom.current_bom_id) === Number(s.bomId), 'isolated empty loom required');
}
async function selectLoom(page, s) {
  await page.goto(UI + '/telares', { waitUntil: 'domcontentloaded' });
  await page.locator('#loom-selector-title').click();
  await page.getByLabel('Telar para operar').selectOption(String(s.loomId));
  const field = page.getByPlaceholder('Escanea o escribe QR de la ficha');
  await field.fill(s.bomCode);
  await field.press('Enter');
}
function assertLoaded(loom, s) {
  check(Number(loom?.id) === Number(s.loomId) && Number(loom.current_spools_count) === 8 &&
    Number(loom.current_wip_kg) === 7.2 && Number(loom.current_bom_id) === Number(s.bomId), 'fileta readback mismatch');
}
module.exports = { h, check, norm, path, STORE, API, UI, chainContext, readJournal, loginSupervisor, loginGlobal,
  assertNotificationRecipients, assertEmptyLoom, assertLoaded, selectLoom, industrialGlobalSetup };
