'use strict';

const path = require('node:path');
const os = require('node:os');
const { test, expect } = require('@playwright/test');
const { loadSyntheticAccounts } = require('./credential-parser.cjs');

const localDataDir = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const localCredentialsDir = path.join(localDataDir, 'TraceFlow', 'qa-access-credentials');
const credentialsFile = process.env.TRACEFLOW_QA_CREDENTIALS_FILE || path.join(localCredentialsDir, 'qa-manual-access.txt');
const handoffCredentialsFile = process.env.TRACEFLOW_QA_HANDOFF_CREDENTIALS_FILE || path.join(localCredentialsDir, 'qa-supervisor-extrusion-handoff.txt');
const frontendUrl = process.env.TRACEFLOW_QA_FRONTEND_URL || 'http://127.0.0.1:5174';
const apiOrigin = process.env.TRACEFLOW_QA_API_ORIGIN || 'http://127.0.0.1:4001';

function assertLoopbackEndpoint(value, expectedPort, label) {
  let endpoint;
  try { endpoint = new URL(value); } catch { throw new Error(label + ' must be a local QA URL.'); }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.port !== expectedPort) {
    throw new Error(label + ' must use loopback port ' + expectedPort + '.');
  }
  return endpoint;
}

assertLoopbackEndpoint(frontendUrl, '5174', 'TRACEFLOW_QA_FRONTEND_URL');
assertLoopbackEndpoint(apiOrigin, '4001', 'TRACEFLOW_QA_API_ORIGIN');
const loginUrl = '/api/auth/login';
const meUrl = '/api/auth/me';
const usersUrl = '/api/users';
const globalAdminRoles = new Set(['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN']);
const areaAdminRoles = new Set([
  'ADMIN_EXT', 'ADMIN_EXTRUSION', 'ADMIN_ALM', 'ADMIN_ALMACEN',
  'ADMIN_TELARES', 'ADMIN_TEL', 'ADMIN_LAMINADO', 'ADMIN_GLOBO', 'ADMIN_CORTE',
]);

function getRoleCode(user) {
  return String(typeof user?.role === 'string' ? user.role : user?.role?.code || user?.role?.name || '')
    .toUpperCase();
}

function canManageUsers(role) {
  return globalAdminRoles.has(role) || areaAdminRoles.has(role);
}

function roleMayUseArea(role, area) {
  if (globalAdminRoles.has(role)) return true;
  if (area === 'EXTRUSION') return ['ADMIN_EXT', 'ADMIN_EXTRUSION', 'SUPERVISOR_EXTRUSION', 'OPERADOR_EXTRUSION'].includes(role);
  if (area === 'TELARES') return ['ADMIN_TELARES', 'ADMIN_TEL', 'SUPERVISOR_TELARES', 'OPERADOR_TELARES'].includes(role);
  return false;
}

function normalizeAccountArea(user) {
  const code = user?.area?.code || user?.role?.area?.code || '';
  return String(code).toUpperCase() || null;
}

const accounts = loadSyntheticAccounts({ profileFile: credentialsFile, handoffFile: handoffCredentialsFile });

test('QA backend guard authorizes only the disposable target before account tests', async ({ request }) => {
  const response = await request.get(`${apiOrigin}/api/health/test-target`);
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.message).toBe('Destino desechable verificado');
  expect(body.data?.verified ?? body.verified).toBe(true);
});

for (const account of accounts) {
  test(`synthetic account ${String(account.index).padStart(2, '0')} ${account.role}: real form, RBAC, responsive session, logout`, async ({ page }) => {
      // Playwright creates a fresh BrowserContext for this test. No storageState is read or written.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(new URL('/login', frontendUrl).toString(), { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Acceso al sistema' })).toBeVisible();
      await expect(page.evaluate(() => localStorage.getItem('auth_token'))).resolves.toBeNull();

      await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
      await page.getByRole('textbox', { name: 'Contraseña' }).fill(account.password);

      const loginResponsePromise = page.waitForResponse((response) => {
        const request = response.request();
        return request.method() === 'POST'
          && new URL(response.url()).origin === apiOrigin
          && new URL(response.url()).pathname === loginUrl;
      });
      await page.getByRole('button', { name: 'Ingresar al sistema' }).click();

      const loginResponse = await loginResponsePromise;
      expect(loginResponse.ok()).toBeTruthy();
      const loginBody = await loginResponse.json();
      const payload = loginBody?.data || loginBody;
      const user = payload?.user;
      expect(typeof payload?.token === 'string' && payload.token.length > 0).toBeTruthy();
      expect(Boolean(user)).toBeTruthy();
      expect(String(user?.username || user?.payroll_number || '') === account.username).toBeTruthy();
      expect(getRoleCode(user)).toBe(account.role);
      expect(normalizeAccountArea(user)).toBe(account.area);
      await expect(page).toHaveURL(/\/dashboard$/);
      await expect(page.getByRole('button', { name: 'Cerrar sesión' })).toBeVisible();

      const managementAllowed = canManageUsers(account.role);
      const usersApiStatus = await page.evaluate(async ({ apiOrigin, usersUrl }) => {
        const token = localStorage.getItem('auth_token');
        const response = await fetch(`${apiOrigin}${usersUrl}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        return response.status;
      }, { apiOrigin, usersUrl });
      expect(usersApiStatus).toBe(managementAllowed ? 200 : 403);

      const usersMenuLink = page.getByRole('link', { name: 'Usuarios', exact: true });
      if (managementAllowed) {
        const usersMenuGroup = page.getByRole('button', { name: 'Gestión de Usuarios' });
        await expect(usersMenuGroup).toBeVisible();
        if (await usersMenuGroup.getAttribute('aria-expanded') !== 'true') {
          await usersMenuGroup.click();
        }
        await expect(usersMenuLink).toBeVisible();
        await page.goto(new URL('/users', frontendUrl).toString());
        await expect(page).toHaveURL(/\/users$/);
      } else {
        await expect(usersMenuLink).toHaveCount(0);
        await page.goto(new URL('/users', frontendUrl).toString());
        await expect(page).toHaveURL(/\/dashboard$/);
      }

      for (const [area, path] of [
        ['EXTRUSION', '/extrusion/rack-ingress'],
        ['TELARES', '/production/telares'],
      ]) {
        await page.goto(new URL(path, frontendUrl).toString());
        if (roleMayUseArea(account.role, area)) {
          await expect(page).toHaveURL(new RegExp(`${path.replaceAll('/', '\\/')}$`));
        } else {
          await expect(page).toHaveURL(/\/dashboard$/);
        }
      }

      // Check authenticated layout at common phone, tablet, and desktop viewports without saving screenshots or traces.
      for (const viewport of [
        { width: 320, height: 720 },
        { width: 390, height: 844 },
        { width: 768, height: 1024 },
        { width: 1440, height: 900 },
      ]) {
        await page.setViewportSize(viewport);
        const layout = await page.evaluate(() => ({
          width: window.innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          bodyPresent: Boolean(document.body && document.body.children.length),
        }));
        expect(layout.bodyPresent).toBeTruthy();
        expect(layout.documentWidth).toBeLessThanOrEqual(layout.width + 1);
      }

      const meResponsePromise = page.waitForResponse((response) => {
        const request = response.request();
        return request.method() === 'GET'
          && new URL(response.url()).origin === apiOrigin
          && new URL(response.url()).pathname === meUrl;
      });
      const routeBeforeReload = page.url();
      await page.reload({ waitUntil: 'domcontentloaded' });
      const meResponse = await meResponsePromise;
      expect(meResponse.status()).toBe(200);
      await expect(page).toHaveURL(routeBeforeReload);
      const modalLogout = page.getByRole('button', { name: 'Cerrar sesión y salir', exact: true });
      if (await modalLogout.isVisible()) {
        await modalLogout.click();
      } else {
        const layoutLogout = page.getByRole('button', { name: 'Cerrar sesión', exact: true });
        await expect(layoutLogout).toBeVisible();
        await layoutLogout.click();
      }
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.evaluate(() => localStorage.getItem('auth_token'))).resolves.toBeNull();
      await page.goto(new URL('/dashboard', frontendUrl).toString());
      await expect(page).toHaveURL(/\/login$/);
  });
}
