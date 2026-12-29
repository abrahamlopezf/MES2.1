'use strict';

const { test, expect } = require('@playwright/test');
const { loadSyntheticAccounts } = require('./credential-parser.cjs');
const { verifyCanonicalTarget } = require('./canonical-target.cjs');
const { collectHttp } = require('../functional-http-evidence.cjs');

const ui = 'http://127.0.0.1:5174';
const api = 'http://127.0.0.1:4001';
const allowedAuthMethods = new Set(['/api/auth/login', '/api/auth/logout']);
const routes = [
  ['Almacén General', 'Catálogo de Materiales', '/materials'],
  ['Almacén General', 'Inventario Físico', '/warehouse/inventory'],
  ['Almacén General', 'Órdenes de Consumo', '/warehouse/orders'],
  ['Piso de Extrusión', 'Fórmulas y PTI', '/production/formulas'],
  ['Piso de Extrusión', 'Centro de Mezclado', '/production/mixing'],
  ['Piso de Extrusión', 'Tablero de Colas', '/extrusion/board'],
  ['Piso de Telares', 'Terminal de Telares', '/production/telares'],
  ['Piso de Laminado', 'Trabajo en Proceso', '/laminado/wip'],
  ['Piso de Globo', 'Trabajo en Proceso', '/globo/wip'],
  ['Piso de Telares', 'Estación de Corte', '/production/corte'],
];

test.beforeAll(() => verifyCanonicalTarget(api));
collectHttp(test, (_request, endpoint) => allowedAuthMethods.has(endpoint)
  || ['/api/materials', '/api/warehouse/inventory'].includes(endpoint));

async function openSession(page, role, unauthorizedWrites) {
  const account = loadSyntheticAccounts({
    profileFile: process.env.TRACEFLOW_QA_CREDENTIALS_FILE,
    handoffFile: process.env.TRACEFLOW_QA_HANDOFF_CREDENTIALS_FILE,
  }).find((candidate) => candidate.role === role);
  expect(Boolean(account)).toBe(true);
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.route('**/*', (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (![ui, api].includes(origin)) return route.abort();
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return route.continue();
    if (origin === api && request.method() === 'POST' && allowedAuthMethods.has(pathname)) return route.continue();
    unauthorizedWrites.push(request.method());
    return route.abort();
  });

  await page.goto(`${ui}/login`);
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByRole('textbox', { name: 'Contraseña' }).fill(account.password);
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  await expect(page).toHaveURL(`${ui}/dashboard`);
}

async function openAreaScreen(page, area, screen) {
  await page.getByRole('button', { name: 'Áreas', exact: true }).click({ timeout: 4500 });
  await page.getByRole('button').filter({ has: page.getByRole('heading', { name: area, exact: true }) }).click({ timeout: 4500 });
  await page.getByRole('button').filter({ has: page.getByRole('heading', { name: screen, exact: true }) }).click({ timeout: 4500 });
}

test('SUPERADMIN sintético navega por las áreas sin ejecutar operaciones', async ({ page }, testInfo) => {
  test.setTimeout(150000);
  const unauthorizedWrites = [];
  await openSession(page, 'SUPERADMIN', unauthorizedWrites);

  const results = [];
  for (const [area, screen, expectedPath] of routes) {
    const start = performance.now();
    try {
      await openAreaScreen(page, area, screen);
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 5000 }).toMatch(
        expectedPath === '/materials' ? /^\/materials(?:\/list)?$/ : new RegExp(`^${expectedPath}$`),
      );
      await expect(page.locator('h1:visible').first()).toBeVisible({ timeout: 4500 });
      results.push({ screen, expectedPath, state: 'PARTIAL', verified: 'Visible navigation and destination heading', durationMs: Math.round(performance.now() - start) });
    } catch (error) {
      results.push({ screen, expectedPath, state: 'FAIL', failure: error.name, durationMs: Math.round(performance.now() - start) });
    }
  }
  await testInfo.attach('module-navigation', { body: Buffer.from(JSON.stringify(results)), contentType: 'application/json' });
  expect(unauthorizedWrites).toEqual([]);
  expect(results.filter(({ state }) => state === 'FAIL').map(({ screen }) => screen)).toEqual([]);
});

test('ADMIN_ALM consulta y pagina el catálogo y recupera un filtro sin resultados', async ({ page }) => {
  const unauthorizedWrites = [];
  await openSession(page, 'ADMIN_ALM', unauthorizedWrites);
  await openAreaScreen(page, 'Almacén General', 'Catálogo de Materiales');
  const previous = page.getByRole('button', { name: 'Anterior', exact: true });
  const next = page.getByRole('button', { name: 'Siguiente', exact: true });
  await expect(previous).toBeDisabled();
  const materialResponse = (response) => response.request().method() === 'GET'
    && new URL(response.url()).origin === api && new URL(response.url()).pathname === '/api/materials';
  const nextPage = page.waitForResponse(materialResponse);
  await next.click();
  expect((await nextPage).status()).toBe(200);
  await expect(previous).toBeEnabled();

  const search = page.getByPlaceholder('Buscar por código o nombre...');
  await search.fill('TF-AUDIT-E2E-NO-MATCH-585750');
  await expect(page.getByRole('heading', { name: 'No hay materiales con estos filtros' })).toBeVisible();
  await page.getByRole('button', { name: 'Limpiar filtros', exact: true }).first().click();
  await expect(search).toHaveValue('');
  await expect(next).toBeEnabled();
  await expect(previous).toBeDisabled();
  expect(unauthorizedWrites).toEqual([]);
});

test('ADMIN_ALM carga el inventario físico con el formulario real', async ({ page }, testInfo) => {
  const unauthorizedWrites = [];
  await openSession(page, 'ADMIN_ALM', unauthorizedWrites);
  const inventoryResponse = (response) => response.request().method() === 'GET'
    && new URL(response.url()).origin === api && new URL(response.url()).pathname === '/api/warehouse/inventory';
  const firstResponse = page.waitForResponse(inventoryResponse);
  await openAreaScreen(page, 'Almacén General', 'Inventario Físico');
  const response = await firstResponse;
  const error = page.getByRole('alert').filter({ hasText: 'No se pudo cargar el inventario' });
  if (!response.ok()) {
    await expect(error).toBeVisible({ timeout: 15000 });
    await testInfo.attach('inventory-error', { body: await error.screenshot(), contentType: 'image/png' });
    const retryResponse = page.waitForResponse(inventoryResponse);
    await error.getByRole('button', { name: 'Reintentar' }).click();
    const retry = await retryResponse;
    await testInfo.attach('inventory-retry-status', {
      body: Buffer.from(JSON.stringify({ first: response.status(), retry: retry.status() })),
      contentType: 'application/json',
    });
  }
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.success).toBe(true);
  expect(Array.isArray(body.data?.items)).toBe(true);
  await expect(page.getByRole('heading', { name: 'Inventario de Almacén' })).toBeVisible();
  await expect(error).toHaveCount(0);
  if (body.data.items.length) {
    await expect(page.locator('tbody tr').first()).toContainText(body.data.items[0].material.name);
  } else {
    await expect(page.getByText('No se encontraron unidades en stock.').filter({ visible: true })).toBeVisible();
  }
  expect(unauthorizedWrites).toEqual([]);
});
