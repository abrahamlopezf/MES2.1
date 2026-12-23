'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { readField, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const { readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { readAndVerifyExtensionChainV3 } = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { buildFixturePlan } = require('../../backend/src/scripts/qa-industrial-admin/industrial-scenario-fixtures.v1.cjs');
const { sealedRun17Scenario } = require('./run17-sealed-scenario.v1.cjs');
const { discoverFixtureBinding } = require('./industrial-scenario-api-executors.v1.cjs');
const run17 = require('./run17-negative-api.v1.cjs');

function loadOperator(root) {
  const file = path.join(root, 'industrial-accounts.env');
  const stat = fs.lstatSync(file);
  const realRoot = fs.realpathSync(root);
  const realFile = fs.realpathSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(realFile) !== realRoot) throw new Error('Protected RUN-17 account file is invalid.');
  const candidates = fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '').split(/\n\s*\n/).map((block) => ({
    username: readField(block, 'username'), password: readField(block, 'password'),
    role: roleCode(readField(block, 'role')), area: areaCode(readField(block, 'area')),
  })).filter((a) => a.role === 'OPERADOR_TELARES' && a.area === 'TELARES' && /^qa_release_/i.test(a.username || '') && a.password);
  if (candidates.length !== 1) throw new Error('Protected RUN-17 TEST_ONLY operator is missing or ambiguous.');
  return candidates[0];
}

test('RUN-17 rejects incompatible TEST_ONLY PTI through authorized API', async ({ page }) => {
  test.skip(process.env.TRACEFLOW_RUN17_EXECUTE !== '1' || process.env.TRACEFLOW_INDUSTRIAL_SERIALIZED_RUN !== 'RUN-17', 'Explicit serialized RUN-17 execution is required.');
  const localDataDir = process.env.LOCALAPPDATA;
  if (!localDataDir) throw new Error('Protected local store unavailable.');
  const instanceId = readIndustrialExpectedInstanceId(localDataDir);
  const chain = readAndVerifyExtensionChainV3({ localDataDir, expectedInstanceId: instanceId });
  const scenario = sealedRun17Scenario(chain);
  const plan = buildFixturePlan('RUN-17', scenario.executionKey);
  if (plan.fixtureId !== scenario.fixtureId || plan.namespace !== scenario.fixtureNamespace) throw new Error('RUN-17 sealed plan mismatch.');
  const root = path.join(localDataDir, 'TraceFlow', 'qa-industrial');
  const account = loadOperator(root);
  await page.goto(`${run17.UI_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Usuario o No. de Nómina').fill(account.username);
  await page.getByPlaceholder('••••••••').fill(account.password);
  const login = page.waitForResponse((r) => new URL(r.url()).origin === run17.API_ORIGIN && new URL(r.url()).pathname === '/api/auth/login' && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Ingresar al sistema' }).click();
  if ((await login).status() !== 200) throw new Error('RUN-17 authorized login failed.');
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('auth_token')))).toBe(true);
  const api = run17.createApplicationSessionClient(page);
  const binding = await discoverFixtureBinding('RUN-17', plan, api);
  if (Number(binding.loomId) !== Number(scenario.loomId) || Number(binding.bomId) !== Number(scenario.bomId)) throw new Error('RUN-17 live catalog differs from the v3 seal.');
  const result = await run17.executeRun17NegativeApi({ page, api, plan, binding, expectedInstanceId: instanceId });
  const artifact = run17.persistRun17EvidenceOnce(result);
  console.log(`RUN-17 ${result.status}; evidence SHA-256 ${artifact.sha256}`);
  expect(result.status).toBe('PASS');
});
