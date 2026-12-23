'use strict';

const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const { loadSyntheticAccounts } = require('./credential-parser.cjs');
const {
  assertIndustrialTargetResponse,
  readIndustrialExpectedInstanceId,
} = require('../industrial/industrial-target-preflight.cjs');

const localDataDir = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const credentialsDir = path.join(localDataDir, 'TraceFlow', 'qa-access-credentials');
const profileFile = process.env.TRACEFLOW_QA_CREDENTIALS_FILE || path.join(credentialsDir, 'qa-manual-access.txt');
const handoffFile = process.env.TRACEFLOW_QA_HANDOFF_CREDENTIALS_FILE || path.join(credentialsDir, 'qa-supervisor-extrusion-handoff.txt');
const apiOrigin = process.env.TRACEFLOW_QA_API_ORIGIN || 'http://127.0.0.1:4001';
const endpoint = new URL(apiOrigin);

if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.port !== '4001') {
  throw new Error('Provisioning E2E is restricted to http://127.0.0.1:4001.');
}

const accounts = loadSyntheticAccounts({ profileFile, handoffFile });
const extrusionAdmin = accounts.find((account) => account.role === 'ADMIN_EXT' && account.area === 'EXTRUSION');

test('industrial QA user provisioning preserves username and forces password rotation', async ({ request }) => {
  const targetResponse = await request.get('/api/health/test-target');
  expect(targetResponse.status()).toBe(200);
  const targetBody = await targetResponse.json();
  expect(targetBody?.success === true).toBe(true);
  assertIndustrialTargetResponse(
    targetResponse.status(),
    targetBody,
    readIndustrialExpectedInstanceId(localDataDir),
  );
  expect(Boolean(extrusionAdmin)).toBe(true);

  const adminLogin = await request.post('/api/auth/login', {
    data: { identifier: extrusionAdmin.username, password: extrusionAdmin.password },
  });
  expect(adminLogin.status()).toBe(200);
  const adminPayload = (await adminLogin.json())?.data;
  expect(adminPayload?.user?.role?.code === 'ADMIN_EXT' && adminPayload?.user?.area?.code === 'EXTRUSION').toBe(true);
  expect(adminPayload?.user?.must_change_password === false).toBe(true);
  const adminHeaders = { Authorization: `Bearer ${adminPayload.token}` };

  const rolesResponse = await request.get('/api/roles', { headers: adminHeaders });
  expect(rolesResponse.status()).toBe(200);
  const roles = (await rolesResponse.json())?.data || [];
  const operatorRole = roles.find((role) => role.code === 'OPERADOR_EXTRUSION' && role.area_id === adminPayload.user.area.id && role.is_active);
  expect(Boolean(operatorRole)).toBe(true);

  const unique = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const username = `qa_provision_${unique}`;
  let createdUserId = null;
  try {
    const createResponse = await request.post('/api/users', {
      headers: adminHeaders,
      data: {
        first_name: 'QA Integracion',
        last_name: 'Provisionamiento',
        username,
        email: `qa.provision.${unique}@traceflow.invalid`,
        role_id: operatorRole.id,
      },
    });
    expect(createResponse.status()).toBe(201);
    const created = (await createResponse.json())?.data;
    createdUserId = created?.user?.id || null;
    expect(created?.user?.username === username && created?.user?.must_change_password === true).toBe(true);
    const temporaryPassword = created?.temporary_password;
    expect(typeof temporaryPassword === 'string' && temporaryPassword.length >= 8).toBe(true);

    const temporaryLogin = await request.post('/api/auth/login', {
      data: { identifier: username, password: temporaryPassword },
    });
    expect(temporaryLogin.status()).toBe(200);
    const temporarySession = (await temporaryLogin.json())?.data;
    expect(temporarySession?.user?.must_change_password === true).toBe(true);
    const blockedRequest = await request.get('/api/users', {
      headers: { Authorization: `Bearer ${temporarySession.token}` },
    });
    expect(blockedRequest.status()).toBe(403);

    const newPassword = `Qa!${unique}aA9`;
    const passwordChange = await request.post('/api/auth/change-password', {
      headers: { Authorization: `Bearer ${temporarySession.token}` },
      data: { currentPassword: temporaryPassword, newPassword },
    });
    expect(passwordChange.status()).toBe(200);
    const currentUser = await request.get('/api/auth/me', {
      headers: { Authorization: `Bearer ${temporarySession.token}` },
    });
    expect(currentUser.status()).toBe(200);
    expect((await currentUser.json())?.data?.must_change_password === false).toBe(true);

    const rotatedLogin = await request.post('/api/auth/login', {
      data: { identifier: username, password: newPassword },
    });
    expect(rotatedLogin.status()).toBe(200);
    expect((await rotatedLogin.json())?.data?.user?.must_change_password === false).toBe(true);
  } finally {
    if (createdUserId) {
      const deactivation = await request.delete(`/api/users/${encodeURIComponent(createdUserId)}`, {
        headers: adminHeaders,
        data: { reason: 'QA disposable user-provisioning integration test' },
      });
      expect(deactivation.ok()).toBe(true);
    }
  }
});
