'use strict';

const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { loadSyntheticAccounts } = require('../qa-authentication/credential-parser.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');

const localDataDir = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const credentialDirectory = path.join(localDataDir, 'TraceFlow', 'qa-industrial');
const credentialsPath = path.join(credentialDirectory, 'industrial-accounts.env');
const handoffCredentialsPath = path.join(credentialDirectory, 'industrial-handoff.env');
const accounts = loadSyntheticAccounts({ profileFile: credentialsPath, handoffFile: handoffCredentialsPath });
const frontendUrl = process.env.TRACEFLOW_QA_FRONTEND_URL || 'http://127.0.0.1:5174';
const apiOrigin = process.env.TRACEFLOW_QA_API_ORIGIN || 'http://127.0.0.1:4001';
const AREA_ACTOR_CONTRACTS = Object.freeze([
  { role: 'ADMIN_LAMINADO', area: 'LAMINADO', endpoints: [
    ['/api/laminado/specifications', '/laminado/catalogos', 'Catálogo de Laminado'],
    ['/api/laminado/wip-summary', '/laminado/wip', 'WIP Interno & Piso de Laminado'],
  ] },
  { role: 'ADMIN_GLOBO', area: 'GLOBO', endpoints: [
    ['/api/globo/specifications', '/globo/catalogos', 'Catálogo de fórmulas y especificaciones de Liner/Globo'],
    ['/api/globo/wip-summary', '/globo/wip', 'WIP interno y de piso de Liner/Globo'],
  ] },
  { role: 'ADMIN_CORTE', area: 'CORTE', endpoints: [
    ['/api/corte/process-orders', '/corte/laminado-orders', 'Solicitudes de rollos a procesos'],
  ] },
]);

function assertLoopback(value, expectedPort, label) {
  let endpoint;
  try { endpoint = new URL(value); } catch { throw new Error(label + ' must be a local QA URL.'); }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.port !== expectedPort) {
    throw new Error(label + ' must use loopback port ' + expectedPort + '.');
  }
}

assertLoopback(frontendUrl, '5174', 'TRACEFLOW_QA_FRONTEND_URL');
assertLoopback(apiOrigin, '4001', 'TRACEFLOW_QA_API_ORIGIN');

function resolveAreaActor(accountList, expectedRole, expectedArea) {
  const matches = accountList.filter((candidate) => candidate.role === expectedRole && candidate.area === expectedArea);
  if (matches.length !== 1) {
    throw new Error('Protected industrial credentials must contain exactly one ' + expectedRole + ' actor for ' + expectedArea + '.');
  }
  return matches[0];
}

function assertAuthenticatedArea(payload, expectedRole, expectedArea) {
  const user = payload?.data?.user || payload?.user || payload?.data || payload;
  const role = String(typeof user?.role === 'string' ? user.role : user?.role?.code || '').toUpperCase();
  const area = String(user?.area?.code || user?.role?.area?.code || '').toUpperCase();
  if (role !== expectedRole || area !== expectedArea) {
    throw new Error('Authenticated /api/auth/me identity mismatch: expected ' + expectedRole + '/' + expectedArea + ', received ' + (role || 'unknown') + '/' + (area || 'unknown') + '.');
  }
  return { role, area };
}

async function loginThroughForm(page, account, expectedRole, expectedArea) {
  await page.goto(new URL('/login', frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByRole('textbox', { name: 'Contraseña' }).fill(account.password);
  const loginPromise = page.waitForResponse((response) => response.request().method() === 'POST'
    && new URL(response.url()).origin === apiOrigin
    && new URL(response.url()).pathname === '/api/auth/login');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  const response = await loginPromise;
  if (response.status() !== 200) throw new Error('The real QA login form rejected the synthetic account.');
  const body = await response.json();
  const payload = body?.data || body;
  if (!payload?.token) throw new Error('The real login response did not return an authenticated token.');

  const meResponse = await page.request.get(apiOrigin + '/api/auth/me', {
    headers: { Authorization: 'Bearer ' + payload.token },
  });
  const meBody = await meResponse.json().catch(() => null);
  if (meResponse.status() !== 200) throw new Error('Authenticated /api/auth/me returned HTTP ' + meResponse.status() + '.');
  return assertAuthenticatedArea(meBody, expectedRole, expectedArea);
}

async function expectReadEndpoint(page, pathname, route, heading) {
  const endpointPromise = page.waitForResponse((response) => response.request().method() === 'GET'
    && new URL(response.url()).origin === apiOrigin
    && new URL(response.url()).pathname === pathname);
  await page.goto(new URL(route, frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
  const response = await endpointPromise;
  if (response.status() !== 200) {
    const body = await response.json().catch(() => null);
    const errorCode = String(body?.code || body?.error?.code || body?.errorCode || 'UNSPECIFIED').slice(0, 80);
    throw new Error('Read-only endpoint ' + pathname + ' returned HTTP ' + response.status() + ' (code ' + errorCode + ').');
  }
}

for (const contract of AREA_ACTOR_CONTRACTS) {
  test(`${contract.area} abre sus vistas reales de consulta sin mutar estado`, async ({ browser, request }) => {
    const guard = await request.get(apiOrigin + '/api/health/test-target');
    const guardBody = await guard.json().catch(() => null);
    assertIndustrialTargetResponse(guard.status(), guardBody, readIndustrialExpectedInstanceId());

    const account = resolveAreaActor(accounts, contract.role, contract.area);
    const context = await browser.newContext();
    const mutatingRequests = [];
    try {
      const page = await context.newPage();
      const authenticated = await loginThroughForm(page, account, contract.role, contract.area);
      expect(authenticated).toEqual({ role: contract.role, area: contract.area });

      page.on('request', (requestEvent) => {
        const url = new URL(requestEvent.url());
        if (url.origin !== apiOrigin || !url.pathname.startsWith('/api/')) return;
        const method = requestEvent.method().toUpperCase();
        if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) mutatingRequests.push({ method, path: url.pathname });
      });

      for (const [endpoint, route, heading] of contract.endpoints) {
        await expectReadEndpoint(page, endpoint, route, heading);
      }
      expect(mutatingRequests).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test('pure area actor contracts reject cross-area identities', () => {
  expect(resolveAreaActor([
    { username: 'fixture-laminado', role: 'ADMIN_LAMINADO', area: 'LAMINADO' },
    { username: 'fixture-globo', role: 'ADMIN_GLOBO', area: 'GLOBO' },
  ], 'ADMIN_GLOBO', 'GLOBO').username).toBe('fixture-globo');
  expect(() => resolveAreaActor([
    { username: 'fixture-laminado', role: 'ADMIN_LAMINADO', area: 'LAMINADO' },
  ], 'ADMIN_LAMINADO', 'GLOBO')).toThrow(/exactly one ADMIN_LAMINADO actor for GLOBO/);
  expect(() => assertAuthenticatedArea({ data: { role: { code: 'ADMIN_GLOBO' }, area: { code: 'GLOBO' } } }, 'ADMIN_LAMINADO', 'LAMINADO'))
    .toThrow(/identity mismatch/);
});
